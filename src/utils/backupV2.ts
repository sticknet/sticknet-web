/**
 * Backup format v2 for Vault secrets, as the mobile app seals them since the audit release (stick-protocol
 * `server/KEY_BACKUP.md`, "integrator data"). One Argon2id derivation per account under the account's backup salt,
 * HKDF-SHA256 to the key-encryption key (kek), AES-256-GCM per item with the account and the purpose bound as
 * associated data. Stored as `cipher + salt`, the salt's 44 base64 characters last, the shape v1 already uses.
 *
 *   master = Argon2id(password, backupSalt; set 0x01: 64 MiB, 3 passes, 4 lanes; set 0x02: 32 MiB, 4 passes, 4 lanes)
 *   kek    = HKDF-SHA256(master, salt = empty, info = "stick-kek-v2", 32 bytes)
 *   cipher = 0x02 ∥ set ∥ nonce(12) ∥ AES-256-GCM(kek, nonce, plaintext, aad = "stick-data-v2|<account id>|vault")
 *
 * A v2 item always carries the account's backup salt, a v1 item a random per-item salt, so the two formats are told
 * apart by the header and the salt together, never by a length. A cipher classified as v2 that fails its tag is an
 * authentication failure and is never retried as v1.
 *
 * Everything here is pure apart from the kek cache; the password store and the server are the callers' concern.
 */
import argon2 from 'argon2-browser';
import {fromByteArray, toByteArray} from 'base64-js';

export const VERSION_2 = 0x02;
export const PARAMETER_SET_64MIB = 0x01;
export const PARAMETER_SET_32MIB = 0x02;
export const SALT_LENGTH = 32;
export const NONCE_LENGTH = 12;
export const TAG_LENGTH = 16;
export const KEY_LENGTH = 32;
export const HKDF_INFO = 'stick-kek-v2';
export const DATA_AAD_PREFIX = 'stick-data-v2|';
export const VAULT_PURPOSE = 'vault';
/** The base64 of a 32-byte salt: what the last characters of a stored Vault cipher are. */
export const SALT_BASE64_LENGTH = 44;

export type ParameterSet = typeof PARAMETER_SET_64MIB | typeof PARAMETER_SET_32MIB;

/** The account's backup salt and parameter set, learned from its key rows at login (`backupTargetOf`). */
export type BackupTarget = {salt: string; set: ParameterSet};

export type Argon2Parameters = {mem: number; time: number; parallelism: number};

export function argon2Parameters(set: number): Argon2Parameters {
    if (set === PARAMETER_SET_64MIB) return {mem: 64 * 1024, time: 3, parallelism: 4};
    if (set === PARAMETER_SET_32MIB) return {mem: 32 * 1024, time: 4, parallelism: 4};
    throw new Error(`unknown backup parameter set ${set}`);
}

export function isKnownParameterSet(set: number): set is ParameterSet {
    return set === PARAMETER_SET_64MIB || set === PARAMETER_SET_32MIB;
}

/** Decodes base64 or returns null; the library throws on some malformed input and returns garbage on other. */
export function decode(base64: string): Uint8Array | null {
    if (typeof base64 !== 'string' || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return null;
    try {
        return toByteArray(base64);
    } catch {
        return null;
    }
}

/** Splits a stored Vault value into its cipher and its salt, both base64, or null when it cannot be one. */
export function splitStored(stored: string): {cipher: string; salt: string} | null {
    if (typeof stored !== 'string' || stored.length <= SALT_BASE64_LENGTH) return null;
    return {
        cipher: stored.substring(0, stored.length - SALT_BASE64_LENGTH),
        salt: stored.substring(stored.length - SALT_BASE64_LENGTH),
    };
}

export type Format = 'v2' | 'v1' | 'invalid' | 'unknown';

/**
 * What a stored Vault value is. A value whose decoded cipher starts with the version byte and a known set and is
 * long enough to hold a nonce and a tag has a v2 header, and is never treated as v1: it is `v2` when its salt is
 * the account's backup salt and its set byte is the account's set (`target`, learned from the account's key rows),
 * and `unknown` otherwise, which the caller refuses to open. So a v2 item is never run through the unauthenticated
 * v1 path, whatever the server says about the account (an omitted key row, an altered salt, a flipped set byte
 * all end in `unknown`, never in CBC). The price is a v1 item whose random IV happens to start with the v2 bytes,
 * one in 32768: unreadable on the web, readable on the app. Everything without a v2 header is `v1`. `invalid`
 * when the salt is not 32 bytes of base64 or the cipher is not base64.
 */
export function classify(stored: string, target: BackupTarget | null | undefined): Format {
    const parts = splitStored(stored);
    if (!parts) return 'invalid';
    const salt = decode(parts.salt);
    const cipher = decode(parts.cipher);
    if (!salt || salt.length !== SALT_LENGTH || !cipher) return 'invalid';
    const looksV2 =
        cipher.length >= 2 + NONCE_LENGTH + TAG_LENGTH && cipher[0] === VERSION_2 && isKnownParameterSet(cipher[1]);
    if (!looksV2) return 'v1';
    if (target && parts.salt === target.salt && cipher[1] === target.set) return 'v2';
    return 'unknown';
}

/** The associated data of a Vault item: the account and the purpose, what the mobile library binds. */
export function dataAad(accountId: string, purpose: string = VAULT_PURPOSE): Uint8Array {
    return new TextEncoder().encode(`${DATA_AAD_PREFIX}${accountId}|${purpose}`);
}

/** `kek = HKDF-SHA256(master, salt = empty, info, 32)` as in RFC 5869, with WebCrypto. */
export async function kekFromMaster(master: Uint8Array): Promise<CryptoKey> {
    const ikm = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        {name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(HKDF_INFO)},
        ikm,
        KEY_LENGTH * 8,
    );
    return crypto.subtle.importKey('raw', bits, {name: 'AES-GCM'}, false, ['encrypt', 'decrypt']);
}

/** Argon2id on the calling thread. The worker path (`deriveMaster`) is preferred; this is its fallback. */
export async function argon2idMaster(password: string, salt: Uint8Array, set: ParameterSet): Promise<Uint8Array> {
    const params = argon2Parameters(set);
    const result = await argon2.hash({
        pass: password,
        salt,
        type: argon2.ArgonType.Argon2id,
        mem: params.mem,
        time: params.time,
        parallelism: params.parallelism,
        hashLen: KEY_LENGTH,
    });
    return result.hash;
}

type MasterDeriver = (password: string, salt: Uint8Array, set: ParameterSet) => Promise<Uint8Array>;

let deriver: MasterDeriver | null = null;

/** Lets the app install the worker-backed derivation (`argon2Worker.ts`); tests install a fake. */
export function setMasterDeriver(fn: MasterDeriver | null) {
    deriver = fn;
}

/** The master key: through the installed deriver when there is one, on this thread otherwise. */
export async function deriveMaster(password: string, salt: Uint8Array, set: ParameterSet): Promise<Uint8Array> {
    if (deriver) {
        try {
            return await deriver(password, salt, set);
        } catch (error) {
            console.warn('backup v2: worker derivation failed, deriving on the main thread', error);
        }
    }
    return argon2idMaster(password, salt, set);
}

const kekCache = new Map<string, Promise<CryptoKey>>();

function cacheKey(accountId: string, target: BackupTarget): string {
    return `${accountId}|${target.salt}|${target.set}`;
}

/**
 * The kek for the account and target, derived once and cached in memory for the session (a promise, so two callers
 * racing share one derivation). Cleared by `clearBackupKeys` at logout.
 */
export function unlock(accountId: string, password: string, target: BackupTarget): Promise<CryptoKey> {
    const key = cacheKey(accountId, target);
    const cached = kekCache.get(key);
    if (cached) return cached;
    const salt = decode(target.salt);
    if (!salt || salt.length !== SALT_LENGTH)
        return Promise.reject(new Error('backup v2: the backup salt is not 32 bytes'));
    const pending = deriveMaster(password, salt, target.set).then(kekFromMaster);
    kekCache.set(key, pending);
    pending.catch(() => kekCache.delete(key));
    return pending;
}

export function clearBackupKeys() {
    kekCache.clear();
}

/** Thrown when a v2 item does not authenticate: a modified cipher, another account, another salt, another password. */
export class VaultItemError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'VaultItemError';
    }
}

/**
 * Opens a v2 cipher (decoded bytes) under the kek. Throws `VaultItemError` on any failure; never falls back to v1.
 * The set byte is not under the tag, so with `set` the caller says which set the kek was derived with and a cipher
 * naming another is refused, as the app refuses it (the app derives from the cipher's byte).
 */
export async function openV2(
    kek: CryptoKey,
    cipher: Uint8Array,
    aad: Uint8Array,
    set?: ParameterSet,
): Promise<Uint8Array> {
    if (cipher.length < 2 + NONCE_LENGTH + TAG_LENGTH || cipher[0] !== VERSION_2 || !isKnownParameterSet(cipher[1])) {
        throw new VaultItemError('not a v2 cipher');
    }
    if (set !== undefined && cipher[1] !== set) throw new VaultItemError('the cipher names another parameter set');
    const nonce = cipher.subarray(2, 2 + NONCE_LENGTH);
    const sealed = cipher.subarray(2 + NONCE_LENGTH);
    try {
        const plain = await crypto.subtle.decrypt(
            {name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: TAG_LENGTH * 8},
            kek,
            sealed,
        );
        return new Uint8Array(plain);
    } catch {
        throw new VaultItemError('the item does not authenticate');
    }
}

/** Seals `plaintext` under the kek with a fresh nonce; returns the cipher bytes to store before the salt. */
export async function sealV2(
    kek: CryptoKey,
    set: ParameterSet,
    plaintext: Uint8Array,
    aad: Uint8Array,
    nonce?: Uint8Array,
): Promise<Uint8Array> {
    const iv = nonce ?? crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
    if (iv.length !== NONCE_LENGTH) throw new Error('backup v2: the nonce must be 12 bytes');
    const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
            {name: 'AES-GCM', iv, additionalData: aad, tagLength: TAG_LENGTH * 8},
            kek,
            plaintext,
        ),
    );
    const out = new Uint8Array(2 + NONCE_LENGTH + sealed.length);
    out[0] = VERSION_2;
    out[1] = set;
    out.set(iv, 2);
    out.set(sealed, 2 + NONCE_LENGTH);
    return out;
}

/** Opens a stored v2 Vault value (`cipher + salt`) to text: only one `classify` calls `v2` for the target. */
export async function openVaultText(
    kek: CryptoKey,
    stored: string,
    accountId: string,
    target: BackupTarget,
): Promise<string> {
    if (classify(stored, target) !== 'v2') throw new VaultItemError('not a v2 item of this account');
    const parts = splitStored(stored);
    const cipher = parts && decode(parts.cipher);
    if (!cipher) throw new VaultItemError('not a stored cipher');
    return new TextDecoder('utf-8').decode(await openV2(kek, cipher, dataAad(accountId), target.set));
}

/** Seals text as a stored v2 Vault value (`cipher + salt`) under the account's target. */
export async function sealVaultText(
    kek: CryptoKey,
    target: BackupTarget,
    text: string,
    accountId: string,
): Promise<string> {
    const cipher = await sealV2(kek, target.set, new TextEncoder().encode(text), dataAad(accountId));
    return fromByteArray(cipher) + target.salt;
}

type KeyRow = {cipher?: unknown; salt?: unknown};
type KeyBundle = {identityKeys?: KeyRow[]; signedPreKeys?: KeyRow[]; preKeys?: KeyRow[]};

/**
 * The account's backup target from its key rows (`fetch-key-bundle`): the salt and set every v2 row carries. Null
 * when no row is v2, the account not having been upgraded by the app yet. Throws when the v2 rows disagree on the
 * salt or the set, or a row is malformed: then nothing is trusted and the caller stays on v1 for the session.
 */
export function backupTargetOf(bundle: KeyBundle): BackupTarget | null {
    let target: BackupTarget | null = null;
    const rows = [...(bundle.identityKeys ?? []), ...(bundle.signedPreKeys ?? []), ...(bundle.preKeys ?? [])];
    rows.forEach((row) => {
        if (typeof row.cipher !== 'string' || typeof row.salt !== 'string')
            throw new Error('backup v2: a key row without cipher and salt');
        const cipher = decode(row.cipher);
        if (!cipher) throw new Error('backup v2: a key row whose cipher is not base64');
        // A v1 key cipher is always 64 bytes; a v2 one 62. The marker decides, the length guards a lookalike.
        const v2 =
            cipher.length === 2 + NONCE_LENGTH + KEY_LENGTH + TAG_LENGTH &&
            cipher[0] === VERSION_2 &&
            isKnownParameterSet(cipher[1]);
        if (!v2) return;
        const salt = decode(row.salt);
        if (!salt || salt.length !== SALT_LENGTH) throw new Error('backup v2: a v2 key row whose salt is not 32 bytes');
        const found: BackupTarget = {salt: row.salt, set: cipher[1] as ParameterSet};
        if (target && (target.salt !== found.salt || target.set !== found.set))
            throw new Error('backup v2: the key rows disagree on the backup salt or set');
        target = found;
    });
    return target;
}

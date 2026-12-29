/**
 * Backup format v2 for Vault secrets against worked vectors computed from the specification (vault_backup_vectors.json:
 * password, salt, set, master, kek, associated data, cipher). The HKDF and AES-GCM steps run on Node's WebCrypto; the
 * Argon2id step is checked once, since WebAssembly Argon2id at 64 MiB belongs to a browser run.
 */
import {webcrypto} from 'crypto';
import {TextDecoder, TextEncoder} from 'util';
import vectors from './vault_backup_vectors.json';

jest.unmock('base64-js');

// The shared Jest setup replaces WebCrypto and base64 with stubs for the action tests; this file needs the real ones.
Object.defineProperty(globalThis, 'crypto', {value: webcrypto, configurable: true});
Object.assign(globalThis, {TextEncoder, TextDecoder});

// Imported after the globals are real, so the module binds to them.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const b64 = jest.requireActual('base64-js') as typeof import('base64-js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const backup = require('./backupV2') as typeof import('./backupV2');

type V2 = (typeof vectors.vectors)[number] & {
    format: 2;
    master: string;
    kek: string;
    aad: string;
    nonce: string;
    parameter_set: number;
    user_id: string;
    backup_salt: string;
    tampered: Record<string, string>;
};
type V1 = (typeof vectors.vectors)[number] & {format: 1};

const v2 = vectors.vectors.filter((v) => v.format === 2) as unknown as V2[];
const v1 = vectors.vectors.filter((v) => v.format === 1) as unknown as V1[];
const target = (v: V2) => ({salt: v.backup_salt, set: v.parameter_set as 1 | 2});

describe('backup format v2 for Vault secrets', () => {
    test('the kek is HKDF-SHA256 of the master with an empty salt and the fixed info', async () => {
        await Promise.all(
            v2.map(async (v) => {
                const kek = await backup.kekFromMaster(b64.toByteArray(v.master));
                // The key is not extractable; prove it by opening the vector's cipher with it.
                const plain = await backup.openV2(kek, b64.toByteArray(v.cipher), new TextEncoder().encode(v.aad));
                expect(new TextDecoder().decode(plain)).toBe(v.plaintext);
                expect(v.aad).toBe(`stick-data-v2|${v.user_id}|vault`);
            }),
        );
    });

    test('a stored value is classified by its header and the account salt, never by its length', () => {
        const t = target(v2[0]);
        v2.forEach((v) => expect(backup.classify(v.stored, target(v))).toBe('v2'));
        const divisible = v2.find((v) => (v as any).cipher_length_divisible_by_16);
        expect(divisible).toBeDefined();
        expect(backup.classify(divisible!.stored, target(divisible!))).toBe('v2');
        // A value with a v2 header is never v1, whatever the server says about the account: with the key rows
        // read and no v2 row among them (target null), with the salt not known (undefined), under another salt,
        // or naming another set, it is unknown and not opened.
        v2.forEach((v) => expect(backup.classify(v.stored, null)).toBe('unknown'));
        v2.forEach((v) => expect(backup.classify(v.stored, undefined)).toBe('unknown'));
        const lookalike = v1.find((v) => v.name.includes('lookalike'))!;
        expect(b64.toByteArray(lookalike.cipher)[0]).toBe(0x02);
        expect(backup.classify(v2[0].stored.slice(0, -44) + lookalike.salt, t)).toBe('unknown');
        const otherSet = v2.find((v) => v.parameter_set !== t.set)!;
        expect(backup.classify(otherSet.stored, t)).toBe('unknown');
        expect(backup.classify(otherSet.stored, target(otherSet))).toBe('v2');
        // A v1 value is v1 under any target; the one whose IV happens to start with the v2 bytes is the price of
        // failing closed: unknown on the web, readable on the app.
        v1.forEach((v) => expect(backup.classify(v.stored, t)).toBe(v.name.includes('lookalike') ? 'unknown' : 'v1'));
        v1.forEach((v) =>
            expect(backup.classify(v.stored, undefined)).toBe(v.name.includes('lookalike') ? 'unknown' : 'v1'),
        );
        // Malformed: a salt that is not 32 bytes, a cipher that is not base64, too short.
        expect(backup.classify('abc', t)).toBe('invalid');
        expect(backup.classify(v2[0].stored.slice(0, -44) + 'AAAA'.repeat(11), t)).toBe('invalid');
        expect(backup.classify(`!!!!${v2[0].backup_salt}`, t)).toBe('invalid');
    });

    test('a v2 item opens under the kek and fails closed on any change', async () => {
        await Promise.all(
            v2.map(async (v) => {
                const kek = await backup.kekFromMaster(b64.toByteArray(v.master));
                expect(await backup.openVaultText(kek, v.stored, v.user_id, target(v))).toBe(v.plaintext);
                const aad = new TextEncoder().encode(v.aad);
                // The set byte is not under the tag: the app derives from it, so a flipped byte must be refused
                // here too, with the set the kek was derived for, and openVaultText refuses it by classification.
                const flippedSet = b64.toByteArray(v.cipher);
                flippedSet[1] = flippedSet[1] === 1 ? 2 : 1;
                await expect(backup.openV2(kek, flippedSet, aad, v.parameter_set as 1 | 2)).rejects.toThrow(
                    backup.VaultItemError,
                );
                await expect(
                    backup.openVaultText(kek, b64.fromByteArray(flippedSet) + v.backup_salt, v.user_id, target(v)),
                ).rejects.toThrow(backup.VaultItemError);
                await expect(
                    backup.openVaultText(kek, v.stored, v.user_id, {salt: v.backup_salt, set: flippedSet[1] as 1 | 2}),
                ).rejects.toThrow(backup.VaultItemError);
                await expect(backup.openV2(kek, b64.toByteArray(v.tampered.bit_flipped_cipher), aad)).rejects.toThrow(
                    backup.VaultItemError,
                );
                await expect(
                    backup.openV2(kek, b64.toByteArray(v.cipher), new TextEncoder().encode(v.tampered.other_user_aad)),
                ).rejects.toThrow(backup.VaultItemError);
                await expect(
                    backup.openV2(
                        kek,
                        b64.toByteArray(v.cipher),
                        new TextEncoder().encode(v.tampered.other_purpose_aad),
                    ),
                ).rejects.toThrow(backup.VaultItemError);
                const cipher = b64.toByteArray(v.cipher);
                const nonceFlipped = new Uint8Array(cipher);
                nonceFlipped[2] ^= 1;
                await expect(backup.openV2(kek, nonceFlipped, aad)).rejects.toThrow(backup.VaultItemError);
                const setChanged = new Uint8Array(cipher);
                setChanged[1] = 0x07;
                await expect(backup.openV2(kek, setChanged, aad)).rejects.toThrow(backup.VaultItemError);
                await expect(backup.openV2(kek, cipher.subarray(0, cipher.length - 1), aad)).rejects.toThrow(
                    backup.VaultItemError,
                );
                // Another account's kek: wrong key, same failure.
                const other = await backup.kekFromMaster(new Uint8Array(32));
                await expect(backup.openV2(other, cipher, aad)).rejects.toThrow(backup.VaultItemError);
            }),
        );
    });

    test('sealing writes a v2 value the opener reads back, with the account salt last', async () => {
        const v = v2[0];
        const kek = await backup.kekFromMaster(b64.toByteArray(v.master));
        const t = target(v);
        const stored = await backup.sealVaultText(kek, t, 'a new note', v.user_id);
        expect(stored.endsWith(v.backup_salt)).toBe(true);
        expect(backup.classify(stored, t)).toBe('v2');
        expect(await backup.openVaultText(kek, stored, v.user_id, t)).toBe('a new note');
        // With the vector's nonce the output is the vector's cipher, byte for byte.
        const sealed = await backup.sealV2(
            kek,
            t.set,
            new TextEncoder().encode(v.plaintext),
            new TextEncoder().encode(v.aad),
            b64.toByteArray(v.nonce),
        );
        expect(b64.fromByteArray(sealed)).toBe(v.cipher);
    });

    test('the backup target comes from the v2 key rows, and only when they agree', () => {
        const v = v2[0];
        const row62 = (set: number, salt = v.backup_salt) => ({
            cipher: b64.fromByteArray(new Uint8Array([0x02, set, ...new Array(60).fill(1)])),
            salt,
        });
        const v1Row = {cipher: b64.fromByteArray(new Uint8Array(64)), salt: v1[0].salt};
        expect(backup.backupTargetOf({identityKeys: [v1Row], preKeys: [v1Row]})).toBeNull();
        expect(backup.backupTargetOf({identityKeys: [row62(1)], signedPreKeys: [v1Row], preKeys: [row62(1)]})).toEqual({
            salt: v.backup_salt,
            set: 1,
        });
        expect(backup.backupTargetOf({preKeys: [row62(2)]})).toEqual({salt: v.backup_salt, set: 2});
        expect(() => backup.backupTargetOf({identityKeys: [row62(1)], preKeys: [row62(2)]})).toThrow();
        expect(() => backup.backupTargetOf({identityKeys: [row62(1)], preKeys: [row62(1, v1[0].salt)]})).toThrow();
        expect(() => backup.backupTargetOf({identityKeys: [{cipher: 5, salt: v.backup_salt}]})).toThrow();
        expect(() => backup.backupTargetOf({identityKeys: [row62(1, 'AAAA')]})).toThrow();
    });

    test('unlock derives once per account and target and the cache clears', async () => {
        const v = v2[0];
        const calls: string[] = [];
        backup.setMasterDeriver(async (password, salt, set) => {
            calls.push(`${password}|${salt.length}|${set}`);
            return b64.toByteArray(v.master);
        });
        const t = target(v);
        const a = backup.unlock(v.user_id, v.password, t);
        const b = backup.unlock(v.user_id, v.password, t);
        expect(a).toBe(b);
        expect(await backup.openVaultText(await a, v.stored, v.user_id, t)).toBe(v.plaintext);
        expect(calls).toEqual([`${v.password}|32|${v.parameter_set}`]);
        backup.clearBackupKeys();
        await backup.unlock(v.user_id, v.password, t);
        expect(calls).toHaveLength(2);
        backup.setMasterDeriver(null);
    });

    test('Argon2id matches the vector for the master key', async () => {
        // The shared setup mocks argon2-browser; the real one loads WebAssembly, which Node runs.
        const argon2 = jest.requireActual('argon2-browser');
        const v = v2.find((x) => x.parameter_set === 2)!; // the cheaper set keeps the test short
        const params = backup.argon2Parameters(v.parameter_set);
        const result = await argon2.hash({
            pass: v.password,
            salt: b64.toByteArray(v.backup_salt),
            type: argon2.ArgonType.Argon2id,
            mem: params.mem,
            time: params.time,
            parallelism: params.parallelism,
            hashLen: 32,
        });
        expect(b64.fromByteArray(result.hash)).toBe(v.master);
    }, 120000);
});

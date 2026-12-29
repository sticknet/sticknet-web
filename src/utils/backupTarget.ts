/**
 * The account's backup target (salt and parameter set of backup format v2) for this session, and the kek derived
 * from it. Learned at login from the account's key rows (`fetch-key-bundle`, which exists for the app's password
 * change and answers under the same lockout as the login), or lazily on the first Vault item after a page reload.
 *
 * Kept in memory only. `globalData.backupTarget` is the target, `null` once the key rows were read and hold no v2
 * row (the account not yet upgraded by the app), `undefined` while unknown; the kek lives in `backupV2`'s cache.
 * Both go at logout (`forgetBackupTarget`). While the target is unknown a value that looks like v2 is not opened at
 * all, so that nothing v2 is ever run through the unauthenticated v1 path.
 */
import storage from 'redux-persist/lib/storage';
import axios from '../actions/myaxios';
import {API} from '../actions/URL';
import {globalData} from '../actions/globalVariables';
import secureStorage from './secureStorage';
import {createPasswordHash} from './pbEncryption';
import {BackupTarget, backupTargetOf, clearBackupKeys, setMasterDeriver, unlock} from './backupV2';

/** How long an answer of "not upgraded" stands before the key rows are asked again. */
export const RECHECK_MS = 10 * 60 * 1000;
/**
 * How long a failed lookup (a request that did not get through, or rows that could not be read) stands before it
 * is tried again: every Vault item asks, so without this a list of notes would be a storm of requests.
 */
export const RETRY_MS = 30 * 1000;
/**
 * How long a lookup the server refused as a wrong password stands. The stored password is then not the account's
 * (changed on the phone); asking again would only count against the account's attempt limit. The user logs in again.
 */
export const UNVERIFIED_MS = RECHECK_MS;

let checkedAt = 0;
let holdUntil = 0;
let inFlight: Promise<BackupTarget | null> | null = null;
let session = 0;
let v2Seen = false;
let workerInstalled = false;

function installWorker() {
    if (workerInstalled) return;
    workerInstalled = true;
    if (typeof Worker === 'undefined' || (typeof process !== 'undefined' && process.env.JEST_WORKER_ID)) return;
    try {
        // Plain JavaScript with webpack's worker syntax; required here so Jest and the type checker never load it.
        // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
        const deriveMasterInWorker = require('./argon2Worker').default;
        setMasterDeriver(deriveMasterInWorker);
    } catch (error) {
        console.warn('backup v2: no worker, deriving on the main thread', error);
    }
}

/** The account id the mobile library binds into the associated data: the user's id. */
export async function accountIdForBackup(): Promise<string | null> {
    return storage.getItem('@userId');
}

type Lookup = {kind: 'target'; target: BackupTarget | null} | {kind: 'unverified'} | {kind: 'unreadable'};

/**
 * Asks the server for the account's key rows under the password hash and takes the backup target from them.
 * `unverified` when the server refused the password or blocked the account, `unreadable` when the rows cannot be
 * read (a malformed row, v2 rows that disagree). A request that does not get through throws.
 */
async function fetchBackupTarget(passwordHash: string, token: string): Promise<Lookup> {
    const {data} = await axios.post(`${API}/api/fetch-key-bundle/`, {passwordHash}, {headers: {Authorization: token}});
    if (!data || data.verified !== true || !data.bundle) return {kind: 'unverified'};
    try {
        return {kind: 'target', target: backupTargetOf(data.bundle)};
    } catch (error) {
        console.warn('backup v2: the key rows could not be read', error);
        return {kind: 'unreadable'};
    }
}

/**
 * Records a lookup's outcome for this session. `mySession` guards against a lookup that outlives a logout; a
 * failure never replaces a target already known (two lookups can overlap at login), it only holds further lookups.
 */
function record(mySession: number, lookup: Lookup | 'failed'): BackupTarget | null {
    if (mySession !== session) return null;
    const now = Date.now();
    const known: BackupTarget | null | undefined = globalData.backupTarget;
    if (lookup === 'failed' || lookup.kind === 'unreadable') {
        holdUntil = now + RETRY_MS;
        return known ?? null;
    }
    if (lookup.kind === 'unverified') {
        holdUntil = now + UNVERIFIED_MS;
        return known ?? null;
    }
    globalData.backupTarget = lookup.target;
    checkedAt = now;
    holdUntil = 0;
    if (lookup.target) v2Seen = true;
    return lookup.target;
}

/** Whether this session has seen the account on v2: a target, or a v2 item. After that no v1 is written. */
export function v2SeenThisSession(): boolean {
    return v2Seen;
}

export function noteV2Seen() {
    v2Seen = true;
}

/**
 * At login: learns the target from the key rows with the hash the login just used, and starts deriving the kek in
 * the background when there is one. Never throws into the login; the caller logs a failure.
 */
export async function learnBackupTarget(
    passwordHash: string,
    token: string,
    password: string,
    accountId: string | null | undefined,
): Promise<void> {
    installWorker();
    const mySession = session;
    const lookup: Promise<BackupTarget | null> = (async () => {
        try {
            return record(mySession, await fetchBackupTarget(passwordHash, token));
        } catch (error) {
            console.warn('backup v2: backup target not learned', error);
            return record(mySession, 'failed');
        }
    })();
    // A Vault item asked for before this answers shares it instead of asking again.
    if (!inFlight) inFlight = lookup;
    const target = await lookup;
    if (inFlight === lookup) inFlight = null;
    if (target && accountId) {
        unlock(accountId, password, target).catch((error) => console.warn('backup v2: key derivation failed', error));
    }
}

/**
 * The target for this session: what login learned, or, after a page reload, what the key rows say for the stored
 * password. Null when the account is on v1 (asked again after `RECHECK_MS`). Undefined when it is not known: no
 * stored password or token, a lookup that failed within `RETRY_MS`, or one the server refused within
 * `UNVERIFIED_MS`. Callers must not open a v2-looking value while it is undefined.
 */
export async function backupTarget(): Promise<BackupTarget | null | undefined> {
    installWorker();
    const known = globalData.backupTarget;
    if (known) return known;
    if (known === null && Date.now() - checkedAt < RECHECK_MS) return null;
    if (Date.now() < holdUntil) return undefined;
    if (inFlight) return inFlight.then(() => globalData.backupTarget);
    const mySession = session;
    const lookup: Promise<BackupTarget | null> = (async () => {
        try {
            const password = await secureStorage.getItem('#Password');
            const passwordSalt = await storage.getItem('#PasswordSalt');
            const token = await storage.getItem('#AuthToken');
            if (!password || !passwordSalt || !token) return record(mySession, 'failed');
            return record(mySession, await fetchBackupTarget(await createPasswordHash(password, passwordSalt), token));
        } catch (error) {
            console.warn('backup v2: backup target not learned', error);
            return record(mySession, 'failed');
        }
    })();
    inFlight = lookup;
    await lookup;
    if (inFlight === lookup) inFlight = null;
    return globalData.backupTarget;
}

/** The kek for the account and target, derived once per session. */
export function backupKek(password: string, target: BackupTarget, accountId: string): Promise<CryptoKey> {
    installWorker();
    return unlock(accountId, password, target);
}

/** At logout and on an account switch: the target and every derived key are dropped; a lookup in flight is ignored. */
export function forgetBackupTarget() {
    session += 1;
    globalData.backupTarget = undefined;
    checkedAt = 0;
    holdUntil = 0;
    inFlight = null;
    v2Seen = false;
    clearBackupKeys();
}

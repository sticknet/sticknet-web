/**
 * The account's backup target (salt and parameter set of backup format v2) for this session, and the kek derived
 * from it. Learned at login from the account's key rows (`fetch-key-bundle`, which exists for the app's password
 * change and answers under the same lockout as the login), or lazily on the first Vault item after a page reload.
 *
 * Kept in memory only: `globalData.backupTarget` is the target (`null` once checked and found absent, the account
 * not yet upgraded by the app; `undefined` when not yet checked), the kek lives in `backupV2`'s cache. Both go at
 * logout (`forgetBackupTarget`).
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

let checkedAt = 0;
let inFlight: Promise<BackupTarget | null> | null = null;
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

/**
 * Asks the server for the account's key rows under the password hash and takes the backup target from them.
 * Requires `verified`; a blocked or failed check, or rows that disagree, leave the target unknown (`undefined`), so
 * nothing v2 is read or written this session and the question is asked again next time.
 */
async function fetchBackupTarget(passwordHash: string, token: string): Promise<BackupTarget | null | undefined> {
    const {data} = await axios.post(`${API}/api/fetch-key-bundle/`, {passwordHash}, {headers: {Authorization: token}});
    if (!data || data.verified !== true || !data.bundle) return undefined;
    return backupTargetOf(data.bundle);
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
    const target = await fetchBackupTarget(passwordHash, token);
    globalData.backupTarget = target;
    checkedAt = Date.now();
    if (target && accountId) {
        unlock(accountId, password, target).catch((error) => console.warn('backup v2: key derivation failed', error));
    }
}

/**
 * The target for this session: what login learned, or, after a page reload, what the key rows say for the stored
 * password. `null` when the account is on v1 (asked again after `RECHECK_MS`), `null` as well when it cannot be
 * learned now (no stored password or token, a failed request), in which case nothing is cached and the next call
 * asks again.
 */
export async function backupTarget(): Promise<BackupTarget | null> {
    installWorker();
    const known = globalData.backupTarget;
    if (known) return known;
    if (known === null && Date.now() - checkedAt < RECHECK_MS) return null;
    if (inFlight) return inFlight;
    inFlight = (async () => {
        try {
            const password = await secureStorage.getItem('#Password');
            const passwordSalt = await storage.getItem('#PasswordSalt');
            const token = await storage.getItem('#AuthToken');
            if (!password || !passwordSalt || !token) return null;
            const target = await fetchBackupTarget(await createPasswordHash(password, passwordSalt), token);
            if (target === undefined) return null;
            globalData.backupTarget = target;
            checkedAt = Date.now();
            return target;
        } catch (error) {
            console.warn('backup v2: backup target not learned', error);
            return null;
        } finally {
            inFlight = null;
        }
    })();
    return inFlight;
}

/** The kek for the account and target, derived once per session. */
export function backupKek(password: string, target: BackupTarget, accountId: string): Promise<CryptoKey> {
    installWorker();
    return unlock(accountId, password, target);
}

/** At logout and on an account switch: the target and every derived key are dropped. */
export function forgetBackupTarget() {
    globalData.backupTarget = undefined;
    checkedAt = 0;
    inFlight = null;
    clearBackupKeys();
}

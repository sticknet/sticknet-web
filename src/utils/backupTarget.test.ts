/**
 * The session's backup target: learned at login, looked up lazily after a reload, held back after a refusal or a
 * failure so that a list of Vault items is not a storm of requests, and dropped at logout.
 */
import storage from 'redux-persist/lib/storage';
import axios from '../actions/myaxios';
import {globalData} from '../actions/globalVariables';
import secureStorage from './secureStorage';
import * as backupV2 from './backupV2';
import {
    backupTarget,
    forgetBackupTarget,
    learnBackupTarget,
    noteV2Seen,
    RETRY_MS,
    v2SeenThisSession,
} from './backupTarget';

jest.mock('../actions/myaxios', () => ({__esModule: true, default: {post: jest.fn()}}));
jest.mock('./secureStorage', () => ({__esModule: true, default: {getItem: jest.fn(), setItem: jest.fn()}}));
jest.mock('./pbEncryption', () => ({createPasswordHash: jest.fn().mockResolvedValue('hash')}));

const post = axios.post as jest.Mock;
const getSecure = secureStorage.getItem as jest.Mock;
const SALT = 'AAAA'.repeat(11);
const v2Row = {cipher: 'v2row', salt: SALT};

describe('the backup target for the session', () => {
    let targetOf: jest.SpyInstance;
    beforeEach(async () => {
        forgetBackupTarget();
        post.mockReset();
        getSecure.mockResolvedValue('password');
        await storage.setItem('#PasswordSalt', 'salt');
        await storage.setItem('#AuthToken', 'Token t');
        await storage.setItem('@userId', 'user-1');
        targetOf = jest
            .spyOn(backupV2, 'backupTargetOf')
            .mockImplementation((bundle: any) => (bundle.v2 ? {salt: SALT, set: 1} : null));
        jest.spyOn(backupV2, 'unlock').mockResolvedValue({} as CryptoKey);
    });
    afterEach(() => jest.restoreAllMocks());

    test('login learns the target with the hash the login used and starts the derivation', async () => {
        post.mockResolvedValue({data: {verified: true, bundle: {v2: true, identityKeys: [v2Row]}}});
        await learnBackupTarget('login-hash', 'Token t', 'password', 'user-1');
        expect(post).toHaveBeenCalledWith(
            expect.stringContaining('/api/fetch-key-bundle/'),
            {passwordHash: 'login-hash'},
            {headers: {Authorization: 'Token t'}},
        );
        expect(globalData.backupTarget).toEqual({salt: SALT, set: 1});
        expect(backupV2.unlock).toHaveBeenCalledWith('user-1', 'password', {salt: SALT, set: 1});
        expect(await backupTarget()).toEqual({salt: SALT, set: 1});
        expect(post).toHaveBeenCalledTimes(1);
    });

    test('an account the app has not upgraded is null, and not asked again for a while', async () => {
        post.mockResolvedValue({data: {verified: true, bundle: {identityKeys: [{cipher: 'v1', salt: 'x'}]}}});
        expect(await backupTarget()).toBeNull();
        expect(await backupTarget()).toBeNull();
        expect(post).toHaveBeenCalledTimes(1);
        expect(globalData.backupTarget).toBeNull();
    });

    test('a refused password leaves the target unknown and does not ask again', async () => {
        post.mockResolvedValue({data: {verified: false, blocked: false}});
        expect(await backupTarget()).toBeUndefined();
        expect(await backupTarget()).toBeUndefined();
        expect(post).toHaveBeenCalledTimes(1);
    });

    test('a failed request is retried only after a pause, and concurrent callers share one request', async () => {
        post.mockRejectedValue(new Error('network'));
        const results = await Promise.all([backupTarget(), backupTarget(), backupTarget()]);
        expect(results).toEqual([undefined, undefined, undefined]);
        expect(post).toHaveBeenCalledTimes(1);
        expect(await backupTarget()).toBeUndefined();
        expect(post).toHaveBeenCalledTimes(1);
        const now = Date.now();
        jest.spyOn(Date, 'now').mockReturnValue(now + RETRY_MS + 1);
        post.mockResolvedValue({data: {verified: true, bundle: {v2: true}}});
        expect(await backupTarget()).toEqual({salt: SALT, set: 1});
        expect(post).toHaveBeenCalledTimes(2);
    });

    test('rows that cannot be read are a failure, not a target', async () => {
        targetOf.mockImplementation(() => {
            throw new Error('disagree');
        });
        post.mockResolvedValue({data: {verified: true, bundle: {v2: true}}});
        expect(await backupTarget()).toBeUndefined();
        expect(globalData.backupTarget).toBeUndefined();
    });

    test('no stored password means no lookup', async () => {
        getSecure.mockResolvedValue(null);
        expect(await backupTarget()).toBeUndefined();
        expect(post).not.toHaveBeenCalled();
    });

    test('a Vault item asked for during the login lookup shares it, and a failure never replaces a known target', async () => {
        let resolve: (value: any) => void = () => {};
        post.mockReturnValueOnce(
            new Promise((r) => {
                resolve = r;
            }),
        );
        const learning = learnBackupTarget('login-hash', 'Token t', 'password', 'user-1');
        const lazy = backupTarget();
        resolve({data: {verified: true, bundle: {v2: true}}});
        await learning;
        expect(await lazy).toEqual({salt: SALT, set: 1});
        expect(post).toHaveBeenCalledTimes(1);
        // A later failed lookup (a second login call racing, say) holds further lookups but keeps the target.
        post.mockRejectedValueOnce(new Error('network'));
        await learnBackupTarget('login-hash', 'Token t', 'password', 'user-1');
        expect(globalData.backupTarget).toEqual({salt: SALT, set: 1});
        expect(await backupTarget()).toEqual({salt: SALT, set: 1});
    });

    test('a v2 target or item marks the session as v2, and logout clears that', async () => {
        expect(v2SeenThisSession()).toBe(false);
        post.mockResolvedValue({data: {verified: true, bundle: {v2: true}}});
        await backupTarget();
        expect(v2SeenThisSession()).toBe(true);
        forgetBackupTarget();
        expect(v2SeenThisSession()).toBe(false);
        noteV2Seen();
        expect(v2SeenThisSession()).toBe(true);
        forgetBackupTarget();
        expect(v2SeenThisSession()).toBe(false);
    });

    test('logout drops the target and a lookup that outlives it is ignored', async () => {
        let resolve: (value: any) => void = () => {};
        post.mockReturnValue(
            new Promise((r) => {
                resolve = r;
            }),
        );
        const learning = learnBackupTarget('login-hash', 'Token t', 'password', 'user-1');
        forgetBackupTarget();
        resolve({data: {verified: true, bundle: {v2: true}}});
        await learning;
        expect(globalData.backupTarget).toBeUndefined();
        expect(backupV2.unlock).not.toHaveBeenCalled();
    });
});

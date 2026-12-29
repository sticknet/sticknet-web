/**
 * The Vault functions over the backup target: what is written in which format, and what is refused. The crypto
 * itself is covered by backupV2.test.ts; here the target and the password store are faked.
 */
import secureStorage from './secureStorage';
import * as backupTarget from './backupTarget';
import * as backupV2 from './backupV2';
import {encryptTextVault, decryptTextVault} from './cryptography';

jest.mock('./secureStorage', () => ({__esModule: true, default: {getItem: jest.fn(), setItem: jest.fn()}}));
jest.mock('./pbEncryption', () => ({
    createPasswordHash: jest.fn().mockResolvedValue('hash'),
    pbEncrypt: jest.fn().mockResolvedValue({cipher: 'v1cipher', salt: 'v1salt'}),
    pbDecrypt: jest.fn().mockResolvedValue('v1 text'),
}));

const getSecure = secureStorage.getItem as jest.Mock;
const SALT = 'AAAA'.repeat(11);
const TARGET = {salt: SALT, set: 1 as const};

describe('Vault secrets over the backup target', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        getSecure.mockResolvedValue('password');
        jest.spyOn(backupTarget, 'accountIdForBackup').mockResolvedValue('user-1');
        jest.spyOn(backupTarget, 'backupKek').mockResolvedValue({} as CryptoKey);
        jest.spyOn(backupV2, 'sealVaultText').mockResolvedValue(`v2cipher${SALT}`);
        jest.spyOn(backupV2, 'openVaultText').mockResolvedValue('v2 text');
    });

    test('an upgraded account writes v2 and reads v2', async () => {
        jest.spyOn(backupTarget, 'backupTarget').mockResolvedValue(TARGET);
        jest.spyOn(backupTarget, 'v2SeenThisSession').mockReturnValue(true);
        jest.spyOn(backupV2, 'classify').mockReturnValue('v2');
        expect(await encryptTextVault('note')).toBe(`v2cipher${SALT}`);
        expect(await decryptTextVault(`v2cipher${SALT}`)).toBe('v2 text');
        expect(backupV2.openVaultText).toHaveBeenCalledWith({}, `v2cipher${SALT}`, 'user-1', TARGET);
    });

    test('an account the key rows show on v1 writes v1, unless the session has seen v2', async () => {
        jest.spyOn(backupTarget, 'backupTarget').mockResolvedValue(null);
        const seen = jest.spyOn(backupTarget, 'v2SeenThisSession').mockReturnValue(false);
        jest.spyOn(backupV2, 'classify').mockReturnValue('v1');
        expect(await encryptTextVault('note')).toBe('v1cipherv1salt');
        expect(await decryptTextVault('v1cipherv1salt')).toBe('v1 text');
        seen.mockReturnValue(true);
        expect(await encryptTextVault('note')).toBeNull();
    });

    test('while the target is unknown nothing is written, and a v2-looking item is refused rather than read as v1', async () => {
        jest.spyOn(backupTarget, 'backupTarget').mockResolvedValue(undefined);
        jest.spyOn(backupTarget, 'v2SeenThisSession').mockReturnValue(false);
        const classify = jest.spyOn(backupV2, 'classify').mockReturnValue('unknown');
        expect(await encryptTextVault('note')).toBeNull();
        await expect(decryptTextVault(`v2cipher${SALT}`)).rejects.toThrow(backupV2.VaultItemError);
        classify.mockReturnValue('v1');
        expect(await decryptTextVault('v1cipherv1salt')).toBe('v1 text');
        classify.mockReturnValue('invalid');
        expect(await decryptTextVault('x')).toBeNull();
    });

    test('a v2 item that does not authenticate is an error, never a v1 retry', async () => {
        jest.spyOn(backupTarget, 'backupTarget').mockResolvedValue(TARGET);
        jest.spyOn(backupV2, 'classify').mockReturnValue('v2');
        (backupV2.openVaultText as jest.Mock).mockRejectedValue(new backupV2.VaultItemError('tag'));
        await expect(decryptTextVault(`v2cipher${SALT}`)).rejects.toThrow(backupV2.VaultItemError);
        const {pbDecrypt} = jest.requireMock('./pbEncryption');
        expect(pbDecrypt).not.toHaveBeenCalledWith(expect.anything(), SALT, expect.anything());
    });
});

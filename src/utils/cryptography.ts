import {fromByteArray, toByteArray} from 'base64-js';
import heic2any from 'heic2any';
import {download} from '../actions/actionTypes';
import secureStorage from './secureStorage';
import {pbDecrypt, pbEncrypt, createPasswordHash} from './pbEncryption';
import {backupTarget, backupKek, accountIdForBackup, noteV2Seen, v2SeenThisSession} from './backupTarget';
import {classify, openVaultText, sealVaultText, VaultItemError} from './backupV2';

export function fileToArrayBuffer(file: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (event) => resolve((event.target as FileReader).result as ArrayBuffer);
        reader.onerror = (error) => reject(error);
        reader.readAsArrayBuffer(file);
    });
}

export async function urlToArrayBuffer(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url);
    const blob = await response.blob();
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(blob);
    });
}

export async function urlToArrayBufferWithProgress(
    url: string,
    uriKey: string | null,
    dispatch: any,
): Promise<ArrayBuffer> {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error('Network response was not ok');
    }
    const totalLength = +response.headers.get('content-length')!;
    if (!totalLength) {
        throw new Error('Content-Length header missing');
    }
    let bytesReceived = 0;
    const chunks: Uint8Array[] = [];
    const reader = response.body!.getReader();
    while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        chunks.push(value);
        bytesReceived += value.length;
        const progress = bytesReceived / totalLength;
        if (uriKey) dispatch({type: download.DOWNLOADING, payload: {uriKey, progress}});
    }
    const combinedChunks = new Uint8Array(bytesReceived);
    chunks.reduce((position, chunk) => {
        combinedChunks.set(chunk, position);
        return position + chunk.length;
    }, 0);
    return combinedChunks.buffer;
}

async function encryptBlob(file: Blob): Promise<{blob: Blob; secret: string} | null> {
    try {
        const fileData = await fileToArrayBuffer(file);

        const encryptionKey = window.crypto.getRandomValues(new Uint8Array(32));
        const hmacKey = window.crypto.getRandomValues(new Uint8Array(32));

        const iv = window.crypto.getRandomValues(new Uint8Array(16));

        const algo = {
            name: 'AES-CBC',
            iv,
        };

        const cryptoKey = await window.crypto.subtle.importKey('raw', encryptionKey, algo, false, ['encrypt']);

        const encryptedData = await window.crypto.subtle.encrypt(algo, cryptoKey, fileData);

        const dataToSign = new Uint8Array([...iv, ...new Uint8Array(encryptedData)]);
        const hmac = await window.crypto.subtle.sign(
            'HMAC',
            await window.crypto.subtle.importKey(
                'raw',
                hmacKey,
                {
                    name: 'HMAC',
                    hash: 'SHA-256',
                },
                false,
                ['sign'],
            ),
            dataToSign,
        );

        const combinedBlob = new Uint8Array([...iv, ...new Uint8Array(encryptedData), ...new Uint8Array(hmac)]);

        const blob = new Blob([combinedBlob], {type: 'application/octet-stream'});

        const digest = await window.crypto.subtle.digest('SHA-256', combinedBlob);
        const digestArray = new Uint8Array(digest);

        const secret = fromByteArray(new Uint8Array([...encryptionKey, ...hmacKey])) + fromByteArray(digestArray);

        const map = {
            blob,
            secret,
        };

        return map;
    } catch (error) {
        console.log('ERROR IN ENCRYPT BLOB: ', error);
    }
    return null;
}

async function decryptBlob(
    fileUrl: string,
    secret: string,
    uriKey: string | null,
    fileType: string,
    dispatch: any,
    isPreview: boolean | undefined,
): Promise<{uri: string; heicUri?: string} | null> {
    try {
        let fileData;
        if (isPreview) fileData = await urlToArrayBuffer(fileUrl);
        else fileData = await urlToArrayBufferWithProgress(fileUrl, uriKey, dispatch);
        const keyData = toByteArray(secret.substring(0, 88));

        const digest = secret.substring(88);

        const calculatedDigest = await window.crypto.subtle.digest('SHA-256', fileData);
        const calculatedDigestArray = fromByteArray(new Uint8Array(calculatedDigest));
        if (digest !== calculatedDigestArray) {
            throw new Error('Validation failed: Digest does not match');
        }

        const encryptionKey = keyData.slice(0, 32);
        const hmacKey = keyData.slice(32);

        const iv = new Uint8Array(fileData.slice(0, 16));

        const hmac = new Uint8Array(fileData, fileData.byteLength - 32, 32);

        const cipherText = new Uint8Array(fileData.slice(16, fileData.byteLength - 32));

        const dataToAuth = fileData.slice(0, fileData.byteLength - 32);

        const hmacImportedKey = await window.crypto.subtle.importKey(
            'raw',
            hmacKey,
            {
                name: 'HMAC',
                hash: 'SHA-256',
            },
            false,
            ['verify'],
        );

        const isValidHmac = await window.crypto.subtle.verify(
            'HMAC',
            hmacImportedKey,
            hmac,
            new Uint8Array(dataToAuth),
        );
        if (!isValidHmac) {
            throw new Error('Validation failed: HMAC does not match');
        }

        const keys = await window.crypto.subtle.importKey(
            'raw',
            encryptionKey,
            {
                name: 'AES-CBC',
                length: 256,
            },
            false,
            ['decrypt'],
        );

        const decrypted = await window.crypto.subtle.decrypt({name: 'AES-CBC', iv: iv.buffer}, keys, cipherText.buffer);

        const blob = new Blob([decrypted], {type: fileType});

        let heicUri;
        if (fileType.toLowerCase().includes('heic') && !isPreview) {
            dispatch({type: download.HEIC_PROCESSING, payload: {uriKey}});
            const heicBlob = await heic2any({blob});
            heicUri = URL.createObjectURL(heicBlob as Blob);
            dispatch({type: download.HEIC_PROCESSING_DONE, payload: {uriKey}});
        }

        const uri = URL.createObjectURL(blob);

        return {uri, heicUri};
    } catch (error) {
        console.log('ERROR IN DECRYPT BLOB: ', error);
        return null;
    }
}

/**
 * Seals a Vault secret: backup format v2 under the account's kek once the app has moved the account to it
 * (`backupTarget`). v1 only for an account the key rows show on v1 and that this session has never seen on v2;
 * while the target is unknown (a lookup that failed or was refused), or once the session has seen a v2 target or
 * item, nothing is written rather than a v1 item, so a server's answer cannot make the web write the weaker
 * format for an upgraded account. Null means the caller must not save.
 */
async function sealVaultSecret(text: string): Promise<string | null> {
    const password = await secureStorage.getItem('#Password');
    if (!password) return null;
    const target = await backupTarget();
    if (target === undefined) return null;
    const accountId = await accountIdForBackup();
    if (!accountId) return null;
    if (target) {
        const kek = await backupKek(password, target, accountId);
        return sealVaultText(kek, target, text, accountId);
    }
    if (v2SeenThisSession()) return null;
    const encrypted = await pbEncrypt(text, password);
    return encrypted.cipher + encrypted.salt;
}

/**
 * Opens a stored Vault secret, v2 or v1, deciding by the header, the salt and the set (`classify`). A v2 item that
 * does not authenticate throws `VaultItemError` and is never retried as v1, and so does any value with a v2 header
 * that is not under the account's known salt and set; a v1 item that does not decrypt returns null, as before. Null
 * for a value that is not a stored cipher at all.
 */
async function openVaultSecret(stored: string): Promise<string | null> {
    const password = await secureStorage.getItem('#Password');
    if (!password) return null;
    const target = await backupTarget();
    const format = classify(stored, target);
    if (format === 'invalid') return null;
    if (format === 'unknown')
        throw new VaultItemError("a v2 item that is not under the account's known backup salt and set");
    if (format === 'v2' && target) {
        noteV2Seen();
        const accountId = await accountIdForBackup();
        if (!accountId) throw new VaultItemError('no account id for the item');
        const kek = await backupKek(password, target, accountId);
        return openVaultText(kek, stored, accountId, target);
    }
    const encryptedSecret = stored.substring(0, stored.length - 44);
    const salt = stored.substring(stored.length - 44);
    return pbDecrypt(encryptedSecret, salt, password);
}

async function encryptFileVault(file: Blob): Promise<{blob: Blob; cipher: string} | null> {
    const response = await encryptBlob(file);
    if (!response) return null;
    const cipher = await sealVaultSecret(response.secret);
    return cipher ? {blob: response.blob, cipher} : null;
}

async function decryptFileVault(
    filePath: string,
    cipher: string,
    uriKey: string | null,
    fileType: string,
    dispatch: any,
    isPreview: boolean | undefined,
): Promise<{uri: string; heicUri?: string} | null> {
    let secret: string | null;
    try {
        secret = await openVaultSecret(cipher);
    } catch (error) {
        console.warn('decryptFileVault: the file secret does not authenticate', error);
        return null;
    }
    if (secret) {
        return decryptBlob(filePath, secret, uriKey, fileType, dispatch, isPreview);
    }
    return null;
}

async function encryptTextVault(text: string): Promise<string | null> {
    return sealVaultSecret(text);
}

/** The note's text, or null when it cannot be read; a v2 note that does not authenticate throws `VaultItemError`. */
async function decryptTextVault(cipher: string): Promise<string | null> {
    return openVaultSecret(cipher);
}

export {
    encryptBlob,
    decryptBlob,
    encryptFileVault,
    decryptFileVault,
    encryptTextVault,
    decryptTextVault,
    createPasswordHash,
};

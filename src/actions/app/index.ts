import {Dispatch} from 'redux';
import {appTemp, cache, download, app} from '../actionTypes';
import {fetchingUri} from '../globalVariables';
import {decryptFileVault} from '../../utils';
import {TFile, TProfilePicture} from '../../types';

type TCacheVaultFileParams = {file: TFile; isPreview?: boolean; callback?: (uri: string) => void};

export function cacheVaultFile({file, isPreview, callback}: TCacheVaultFileParams) {
    return async function (dispatch: Dispatch) {
        const uriKey = isPreview ? file.previewUriKey : file.uriKey;
        dispatch({type: download.DOWNLOADING, payload: {uriKey, progress: 0.001}});
        const cipher = isPreview ? file.previewCipher : file.cipher;
        if (fetchingUri[uriKey]) return;
        fetchingUri[uriKey] = true;
        try {
            const fileUri = isPreview ? file.previewPresignedUrl : file.presignedUrl;
            let uri;
            let heicUri;
            const result = await decryptFileVault(fileUri!, cipher!, uriKey, file.type, dispatch, isPreview);
            if (result) {
                uri = result.uri;
                heicUri = result.heicUri;
            }
            fetchingUri[uriKey] = false;
            if (uri) {
                await dispatch({type: cache.CACHE_FILE_VAULT, payload: {uriKey, uri}});
                if (heicUri)
                    await dispatch({type: cache.CACHE_FILE_VAULT, payload: {uriKey: `${uriKey}-heic`, uri: heicUri}});
                dispatch({type: appTemp.FILE_TEMP_LOADED, payload: uriKey});
                await dispatch({type: download.DOWNLOADED, payload: {uriKey}});
                callback?.(uri);
            } else {
                // No plaintext: the secret did not decrypt (a backup v2 item that does not authenticate, or a v1 one
                // under another password). Not a download that succeeded; the cipher is left as it is.
                await dispatch({type: download.FAILED, payload: {uriKey}});
            }
        } catch (err) {
            fetchingUri[uriKey] = false;
            console.log('ERROR CACHING FILE', err);
            await dispatch({type: download.FAILED, payload: {uriKey}});
        }
    };
}

export function cacheProfilePicture(profilePicture: TProfilePicture) {
    return async function (dispatch: Dispatch) {
        const {selfUri, selfPresignedUrl, selfCipher} = profilePicture;
        const result = await decryptFileVault(selfUri || selfPresignedUrl, selfCipher, null, 'image', dispatch, true);
        dispatch({type: app.PROFILE_PICTURE, payload: result ? result.uri : null});
    };
}

export function cancelMenus() {
    return function (dispatch: Dispatch) {
        dispatch({type: appTemp.CANCEL_MENUS});
    };
}

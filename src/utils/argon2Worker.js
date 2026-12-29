// The worker-backed master derivation for backup v2 (see backupV2.ts, setMasterDeriver). Plain JavaScript so that
// webpack's worker syntax (`new Worker(new URL(..., import.meta.url))`) is handled by the bundler and never reaches
// the TypeScript compiler or Jest; the callers require this file only in a browser that has `Worker`.
import {argon2Parameters} from './backupV2';

let worker = null;
let nextId = 1;
const pending = new Map();
/** A derivation that has not answered by then is given up, and the caller derives on the main thread. */
const TIMEOUT_MS = 120 * 1000;

function getWorker() {
    if (!worker) {
        worker = new Worker(new URL('./argon2.worker.js', import.meta.url));
        worker.onmessage = (event) => {
            const {id, master, error} = event.data;
            const call = pending.get(id);
            if (!call) return;
            pending.delete(id);
            if (error) call.reject(new Error(error));
            else call.resolve(new Uint8Array(master));
        };
        worker.onerror = (event) => {
            pending.forEach((call) => call.reject(new Error(event.message || 'argon2 worker failed')));
            pending.clear();
            worker.terminate();
            worker = null;
        };
    }
    return worker;
}

/** `deriveMaster` through the worker: one Argon2id per call, the password posted to the worker and nowhere else. */
export default function deriveMasterInWorker(password, salt, set) {
    const params = argon2Parameters(set);
    return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
            if (!pending.delete(id)) return;
            reject(new Error('argon2 worker timed out'));
        }, TIMEOUT_MS);
        pending.set(id, {
            resolve: (master) => {
                clearTimeout(timer);
                resolve(master);
            },
            reject: (error) => {
                clearTimeout(timer);
                reject(error);
            },
        });
        getWorker().postMessage({
            id,
            password,
            salt,
            mem: params.mem,
            time: params.time,
            parallelism: params.parallelism,
        });
    });
}

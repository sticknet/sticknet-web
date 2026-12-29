/* eslint-disable no-restricted-globals */
// Argon2id off the main thread: the backup v2 derivation at 64 MiB takes seconds in WebAssembly and would freeze the
// page. Receives {id, password, salt, mem, time, parallelism}; answers {id, master} or {id, error}. The password
// stays in this worker's memory only for the call.
import argon2 from 'argon2-browser';

self.onmessage = async (event) => {
    const {id, password, salt, mem, time, parallelism} = event.data;
    try {
        const result = await argon2.hash({
            pass: password,
            salt,
            type: argon2.ArgonType.Argon2id,
            mem,
            time,
            parallelism,
            hashLen: 32,
        });
        self.postMessage({id, master: result.hash}, [result.hash.buffer]);
    } catch (error) {
        self.postMessage({id, error: String(error && error.message ? error.message : error)});
    }
};

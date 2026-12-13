// Keeps freshly captured/uploaded buffers in memory so the processing page does not have to
// download them again right after upload.
const cache = new Map();
export const putBuffer = (key, value) => cache.set(key, value);
export const takeBuffer = (key) => { const v = cache.get(key); cache.delete(key); return v; };

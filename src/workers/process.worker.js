// Web Worker wrapper around the processing pipeline (keeps the UI responsive).
import { runPipeline } from '../lib/processing/pipeline.js';

self.onmessage = (e) => {
  const { buffer, metadata = {}, options = {} } = e.data;
  try {
    const result = runPipeline(buffer, metadata, options, (key, progress, message) => {
      self.postMessage({ type: 'stage', key, progress, message });
    });
    const { transfer, ...data } = result;
    self.postMessage({ type: 'result', ...data }, transfer);
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message || String(err) });
  }
};

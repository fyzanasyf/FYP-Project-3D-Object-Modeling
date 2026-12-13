// AI image-to-3D through free Hugging Face GPU Spaces (ZeroGPU). One or more photos of an object go
// in; a closed, textured GLB of just that object comes back. The Space removes the background itself
// (its /preprocess_image step), so nothing behind the object ends up in the model.
//
//   1. TRELLIS (Microsoft, community Space)  – takes several views of the same object ("multi-image")
//   2. TRELLIS.2 (Microsoft)                  – single image, newer model, used if (1) is down
//
// Free GPU time is limited per user per day. Without a token every network address gets a small
// anonymous quota; a free Hugging Face token (Profile) raises it. When the quota is used up or a Space
// is down, callers fall back to the on-phone reconstruction.
import { Client, handle_file } from '@gradio/client';

const TOKEN_KEY = 'voxa.hfToken';
const CLOUD_KEY = 'voxa.cloudAI';

export function getHfToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } }
export function setHfToken(t) { try { if (t) localStorage.setItem(TOKEN_KEY, t.trim()); else localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ } }
export function cloudEnabled() { try { return localStorage.getItem(CLOUD_KEY) !== 'off'; } catch { return true; } }
export function setCloudEnabled(on) { try { localStorage.setItem(CLOUD_KEY, on ? 'on' : 'off'); } catch { /* private mode */ } }

/** Error the caller can show; `quota` / `offline` tell it to fall back to the phone. */
export class CloudError extends Error {
  constructor(message, kind = 'failed') { super(message); this.kind = kind; }
}

const fileUrl = (f) => (typeof f === 'string' ? f : f?.url || null);

const SERVICES = [
  {
    id: 'trellis', space: 'trellis-community/TRELLIS', name: 'TRELLIS', maxViews: 4,
    async run(app, files, onStatus) {
      // background removal + crop on the Space (CPU, no GPU quota used)
      const prepared = [];
      for (let i = 0; i < files.length; i++) {
        onStatus(`Cutting out the object (${i + 1} of ${files.length})`);
        try {
          const r = await app.predict('/preprocess_image', { image: handle_file(files[i]) });
          prepared.push(r.data[0]);
        } catch { prepared.push(handle_file(files[i])); }
      }
      const result = await submit(app, '/generate_and_extract_glb', {
        image: prepared[0],
        multiimages: prepared.length > 1 ? prepared.map((p) => ({ image: p, caption: null })) : [],
        seed: 0, ss_guidance_strength: 7.5, ss_sampling_steps: 12, slat_guidance_strength: 3, slat_sampling_steps: 12,
        multiimage_algo: 'stochastic', mesh_simplify: 0.95, texture_size: 1024,
      }, onStatus);
      return fileUrl(result[1]) || fileUrl(result[2]);
    },
  },
  {
    id: 'trellis2', space: 'microsoft/TRELLIS.2', name: 'TRELLIS.2', maxViews: 1,
    async run(app, files, onStatus) {
      onStatus('Cutting out the object');
      let image;
      try { image = (await app.predict('/preprocess_image', { input: handle_file(files[0]) })).data[0]; }
      catch { image = handle_file(files[0]); }
      const result = await submit(app, '/generate_glb', { image, seed: 0, resolution: '1024', decimation_target: 200000, texture_size: 1024 }, onStatus);
      return fileUrl(result[0]);
    },
  },
];

/** Runs a queued Gradio job, reporting queue position, and returns its data (throws on error). */
async function submit(app, endpoint, payload, onStatus) {
  const job = app.submit(endpoint, payload);
  for await (const m of job) {
    if (m.type === 'status') {
      if (m.stage === 'error') throw classify(m.message || 'The AI service reported an error.');
      if (m.stage === 'pending') onStatus(typeof m.position === 'number' && m.position > 0 ? `Waiting in the AI queue (position ${m.position + 1})` : 'Building the 3D model on the AI service');
      else if (m.stage === 'generating') onStatus('Building the 3D model on the AI service');
    } else if (m.type === 'data') {
      return m.data;
    }
  }
  throw new CloudError('The AI service closed the connection without a result.');
}

function classify(message) {
  const text = String(message?.message || message);
  if (/quota|exceeded|Try again in/i.test(text)) {
    return new CloudError(`The free AI GPU allowance is used up for now (${text.replace(/\s*-?\s*https?:\/\/\S+/g, '').trim()}). Add a free Hugging Face token in Profile for more.`, 'quota');
  }
  if (/Failed to fetch|NetworkError|network|offline|ENOTFOUND/i.test(text)) return new CloudError('Could not reach the AI service. Check the internet connection.', 'offline');
  return new CloudError(text.slice(0, 300));
}

/**
 * Builds a textured 3D model of the object in the photos.
 * @param {Blob[]} images  photos of the same object (the first is the main view)
 * @param {{ onStatus?: (msg:string)=>void, token?: string }} [o]
 * @returns {Promise<{ glb: ArrayBuffer, service: string, views: number, ms: number }>}
 */
export async function generateObject(images, { onStatus = () => {}, token = getHfToken() } = {}) {
  if (!images.length) throw new CloudError('No photos to send.');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new CloudError('This device is offline.', 'offline');
  const t0 = performance.now();
  let lastErr = null;
  for (const svc of SERVICES) {
    try {
      onStatus(`Connecting to ${svc.name}`);
      const app = await Client.connect(svc.space, {
        ...(token ? { token } : {}),
        events: ['data', 'status'],
        record_history: false, // do not keep copies of the photos in this browser's storage
      });
      // creates this session's working folder on the Space (what its web page does on load)
      try { await app.predict('/start_session', {}); } catch { /* older versions have no such step */ }
      const files = images.slice(0, svc.maxViews);
      const url = await svc.run(app, files, onStatus);
      if (!url) throw new CloudError(`${svc.name} returned no model.`);
      onStatus('Downloading the model');
      const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (!res.ok) throw new CloudError(`Could not download the model (${res.status}).`);
      const glb = await res.arrayBuffer();
      if (glb.byteLength < 1000) throw new CloudError(`${svc.name} returned an empty model.`);
      return { glb, service: svc.name, space: svc.space, views: files.length, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      lastErr = e instanceof CloudError ? e : classify(e);
      console.warn(`[cloud3d] ${svc.space}:`, e);
      if (lastErr.kind === 'quota') break; // the quota is shared by every Space, trying another will not help
    }
  }
  throw lastErr || new CloudError('The AI service is not available.');
}

/** Picks up to `n` views spread evenly around the capture (front, sides, back). */
export function spreadViews(items, n = 4) {
  if (items.length <= n) return items;
  return Array.from({ length: n }, (_, k) => items[Math.round((k * items.length) / n) % items.length]);
}

// Profile, preferences, device capabilities and module status.
import { useEffect, useState } from 'react';
import Icon from '../components/Icon.jsx';
import { Field, PageHead, Segmented } from '../components/UI.jsx';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../lib/auth.jsx';
import { capabilityReport } from '../lib/capabilities.js';
import { num } from '../lib/format.js';
import { getHfToken, setHfToken, cloudEnabled, setCloudEnabled } from '../lib/ai/cloud3d.js';
import { autoSmooth, effectsSetting, setEffectsSetting } from '../lib/effects.js';

const MODULES = [
  ['M1', 'LiDAR data acquisition', 'Camera capture now (AI image-to-3D, 360° multi-view reconstruction, single-photo depth); LiDAR through the companion iOS app later', 'partial'],
  ['M2', 'Data transfer', 'HTTPS upload straight to Vercel Blob, manual web upload page', 'done'],
  ['M3', 'Data validation', 'Format, PLY structure, metadata, units, SHA-256 (browser and server)', 'done'],
  ['M4', 'Data processing', 'Parse, clean, voxel downsample, statistics, GLB export (Web Worker)', 'done'],
  ['M5', 'User interface', 'Dashboard, upload, processing status, viewer, AR, measurements, history', 'done'],
  ['M6', 'Backend / API', 'Node.js + Express REST API on Vercel Functions, JWT auth', 'done'],
  ['M7', 'Database and scan management', 'MongoDB: users, scans, files, measurements, processing jobs', 'done'],
  ['M8', '3D visualisation', 'Three.js orbit / pan / zoom, colour, height, label and surface modes', 'done'],
  ['M9', 'Augmented reality', 'AR Quick Look (iOS), WebXR (Android), fallback message', 'done'],
  ['M10', 'Measurement', 'Two-point distance, save and list, scale calibration', 'done'],
  ['M11', 'AI semantic segmentation', 'SegFormer-B0 (ADE20K) lifted to 3D; geometric baseline for PLY files', 'done'],
  ['M12', 'AI 3D object detection', 'DETR (COCO) lifted to 3D boxes; clustering boxes for PLY files', 'done'],
  ['M13', 'AI-assisted measurement', 'Room height, footprint, wall spacing and object size suggestions', 'done'],
];

export default function Profile() {
  const { user, updateUser, logout } = useAuth();
  const toast = useToast();
  const [name, setName] = useState(user.name);
  const [prefs, setPrefs] = useState(user.preferences || {});
  const [caps, setCaps] = useState(null);
  const [saving, setSaving] = useState(false);
  const [cloud, setCloud] = useState(cloudEnabled());
  const [token, setToken] = useState(getHfToken());
  const [effects, setEffects] = useState(effectsSetting());
  useEffect(() => { capabilityReport().then(setCaps); }, []);

  const save = async () => {
    setSaving(true);
    try { await updateUser({ name, preferences: prefs }); toast('Profile saved'); }
    catch (e) { toast(e.message, 'bad'); }
    finally { setSaving(false); }
  };

  const yes = (v) => (v ? 'Yes' : 'No');
  return (
    <>
      <PageHead title="Profile" sub={user.email} />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stack">
          <div className="panel stack">
            <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <div className="field"><span>Show distances in</span>
              <Segmented label="Distance units" value={prefs.units || 'metric-cm'} onChange={(v) => setPrefs({ ...prefs, units: v })}
                options={[{ value: 'metric-cm', label: 'Centimetres' }, { value: 'metric-m', label: 'Metres' }]} /></div>
            <label className="field"><span>Default maximum points: {num(prefs.maxPoints || 120000)}</span>
              <input className="range" type="range" min="20000" max="400000" step="10000" value={prefs.maxPoints || 120000} onChange={(e) => setPrefs({ ...prefs, maxPoints: +e.target.value })} />
              <small>120,000 runs smoothly on recent iPhones.</small></label>
            <div className="field"><span>AI engine</span>
              <Segmented label="AI engine" value={prefs.aiDevice || 'auto'} onChange={(v) => setPrefs({ ...prefs, aiDevice: v })}
                options={[{ value: 'auto', label: 'Automatic' }, { value: 'wasm', label: 'CPU' }, { value: 'webgpu', label: 'WebGPU', disabled: !caps?.webgpu }]} />
              <small>Automatic uses the CPU build, which works on every device. WebGPU is faster where it is supported.</small></div>
            <button className="btn" onClick={save} disabled={saving}>{saving && <span className="spinner" />} Save profile</button>
          </div>
          <div className="panel stack">
            <h3 style={{ margin: 0 }}>Online AI 3D models</h3>
            <label className="check" style={{ padding: 0 }}>
              <input type="checkbox" checked={cloud} onChange={(e) => { setCloud(e.target.checked); setCloudEnabled(e.target.checked); }} />
              <span><b>Build object models with online AI</b><br /><span className="small muted">Photos are sent to the TRELLIS AI (through this app's server on fal.ai, or Hugging Face's free GPUs as a backup), which builds a clean, textured model of just the object. When it is off, models are built on this phone.</span></span>
            </label>
            <Field label="Hugging Face token (optional backup)" hint="Only used when the server has no fal.ai key. The free Hugging Face GPU allows about one model a day without a token. Create a free account at huggingface.co, then Settings › Access Tokens › New token (Read), and paste it here. It is stored only on this device.">
              <input className="input" type="password" autoComplete="off" placeholder="hf_…" value={token} onChange={(e) => setToken(e.target.value)} />
            </Field>
            <div className="row">
              <button className="btn secondary small" onClick={() => {
                const t = token.trim();
                if (t && !/^hf_[A-Za-z0-9]{20,}$/.test(t)) { toast('That does not look like a Hugging Face token (it starts with hf_).', 'bad'); return; }
                setHfToken(t); toast(t ? 'Token saved on this device' : 'Token removed');
              }}>Save token</button>
              {token && <button className="btn ghost small" onClick={() => { setToken(''); setHfToken(''); toast('Token removed'); }}>Remove</button>}
            </div>
          </div>
          <div className="panel stack">
            <h3 style={{ margin: 0 }}>Display</h3>
            <div className="field"><span>Visual effects</span>
              <Segmented label="Visual effects" value={effects} onChange={(v) => { setEffects(v); setEffectsSetting(v); }}
                options={[{ value: 'auto', label: 'Automatic' }, { value: 'full', label: 'Full glass' }, { value: 'smooth', label: 'Smooth' }]} />
              <small>Smooth turns off live glass blur and looping animations so taps respond instantly. Automatic uses Smooth on Android phones{autoSmooth() ? ' (on now for this device)' : ''}. The 3D views pick up a change the next time they open.</small></div>
          </div>
          <div className="panel">
            <h3>This device</h3>
            {caps ? (
              <dl className="kv">
                <dt>Camera</dt><dd>{yes(caps.camera)}</dd>
                <dt>Secure connection (needed for camera)</dt><dd>{yes(caps.secureContext)}</dd>
                <dt>AR Quick Look</dt><dd>{yes(caps.quickLook)}</dd>
                <dt>WebXR AR</dt><dd>{yes(caps.webxrAR)}</dd>
                <dt>WebGPU</dt><dd>{yes(caps.webgpu)}</dd>
                <dt>Installed as app</dt><dd>{yes(caps.standalone)}</dd>
                <dt>LiDAR in browser</dt><dd>Not available (needs the iOS app)</dd>
              </dl>
            ) : <span className="spinner" />}
            {caps?.ios && !caps.standalone && <div className="note-box small" style={{ marginTop: 12 }}>Install Voxa: tap Share in Safari, then “Add to Home Screen”.</div>}
          </div>
          <button className="btn danger" onClick={logout}><Icon name="logout" /> Sign out</button>
        </div>
        <div className="panel">
          <h3>Project modules</h3>
          <p className="small muted" style={{ marginTop: 0 }}>What each module of the final year project covers in this build.</p>
          <ul className="checklist">
            {MODULES.map(([code, title, desc, st]) => (
              <li key={code}>
                <span className={`mark ${st === 'done' ? 'ok' : 'wait'}`} style={st !== 'done' ? { background: 'var(--orange)' } : undefined}>{st === 'done' ? '✓' : '½'}</span>
                <div><div className="small" style={{ fontWeight: 600 }}>{code} · {title}</div><div className="msg">{desc}</div></div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}

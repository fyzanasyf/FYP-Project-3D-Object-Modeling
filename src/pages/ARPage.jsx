// M9 – AR page: AR Quick Look on iPhone/iPad, WebXR on Android, clear fallback elsewhere.
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import Icon from '../components/Icon.jsx';
import { PageHead, Segmented } from '../components/UI.jsx';
import { api } from '../lib/api.js';
import { buildARModel, startWebXR } from '../lib/three/ar.js';
import { exportUSDZ, exportGLB } from '../lib/three/build.js';
import { isIOS, isStandalone, supportsQuickLook, supportsWebXRAR } from '../lib/capabilities.js';
import { distance } from '../lib/format.js';

export default function ARPage() {
  const { id } = useParams();
  const overlayRef = useRef(null);
  const endRef = useRef(null);
  const [data, setData] = useState(null);
  const [caps, setCaps] = useState(null);
  const [fit, setFit] = useState('real');
  const [status, setStatus] = useState('');
  const [prepared, setPrepared] = useState(null); // { usdzUrl, glbUrl, model, size }
  const [inSession, setInSession] = useState(false);
  const [placed, setPlaced] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api(`/api/scans/${id}`).then(setData).catch((e) => setError(e.message));
    (async () => setCaps({ ios: isIOS(), quickLook: supportsQuickLook(), webxr: await supportsWebXRAR(), standalone: isStandalone() }))();
    return () => endRef.current?.();
  }, [id]);

  useEffect(() => () => {
    if (prepared?.usdzUrl) URL.revokeObjectURL(prepared.usdzUrl);
    if (prepared?.glbUrl) URL.revokeObjectURL(prepared.glbUrl);
  }, [prepared]);

  const prepare = async () => {
    setError(''); setPrepared(null);
    try {
      const files = data.files;
      const model = await buildARModel({
        meshUrl: files.find((f) => f.kind === 'mesh')?.url,
        processedUrl: files.find((f) => f.kind === 'processed')?.url,
        scaleFactor: data.scan.scaleFactor || 1,
        fit,
        onStatus: setStatus,
      });
      let usdzUrl = null, glbUrl = null;
      if (caps.ios || !caps.webxr) {
        setStatus('Creating USDZ for AR Quick Look');
        const usdz = await exportUSDZ(model);
        usdzUrl = URL.createObjectURL(new Blob([usdz], { type: 'model/vnd.usdz+zip' }));
      }
      setStatus('Creating GLB');
      const glb = await exportGLB(model);
      glbUrl = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
      setPrepared({ usdzUrl, glbUrl, model, size: model.userData.realSize });
      setStatus('');
    } catch (e) {
      setStatus('');
      setError('Could not prepare the AR model: ' + e.message);
    }
  };

  const startXR = async () => {
    try {
      setPlaced(false);
      setInSession(true);
      endRef.current = await startWebXR(prepared.model, overlayRef.current, {
        onPlaced: () => setPlaced(true),
        onEnd: () => { setInSession(false); endRef.current = null; },
      });
    } catch (e) {
      setInSession(false);
      setError('Could not start AR: ' + e.message);
    }
  };

  if (!data && !error) return <p className="muted row"><span className="spinner" /> Loading</p>;
  const scan = data?.scan;
  const supported = caps && (caps.quickLook || caps.webxr);

  return (
    <>
      <PageHead title="View in AR" sub={scan ? `Place “${scan.title}” in your space.` : ''}
        action={<Link to={`/scans/${id}`} className="icon-btn" aria-label="Back to viewer"><Icon name="back" /></Link>} />
      {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stage-dark" style={{ aspectRatio: '4 / 3' }}>
          {scan?.thumbnailUrl ? <img src={scan.thumbnailUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            : <div className="viewer-loading"><Icon name="cube" size={40} /></div>}
        </div>

        <div className="panel stack">
          {caps && !supported && (
            <div className="note-box">
              <b>AR is not available on this device.</b><br />
              AR works in Safari on iPhone and iPad (AR Quick Look) and in Chrome on ARCore Android phones (WebXR). On this device you can still use the 3D viewer or download the model.
            </div>
          )}
          {caps?.ios && caps.standalone && (
            <p className="tiny muted" style={{ margin: 0 }}>If AR Quick Look does not open from the home-screen app, open this page in Safari.</p>
          )}
          <div className="field"><span>Size in AR</span>
            <Segmented label="Size" value={fit} onChange={(v) => { setFit(v); setPrepared(null); }}
              options={[{ value: 'real', label: 'Real size' }, { value: 'table', label: 'Table-top model' }]} />
            <small className="muted">{fit === 'real' ? 'Uses the scan’s scale, including your calibration.' : 'Shrinks the scan to about 35 cm so you can walk around it on a desk.'}</small>
          </div>

          {!prepared && (
            <button className="btn depth" onClick={prepare} disabled={!!status || !caps}>
              {status ? <><span className="spinner" /> {status}</> : <><Icon name="ar" /> Prepare AR model</>}
            </button>
          )}

          {prepared && (
            <div className="stack">
              {prepared.size && <p className="small muted" style={{ margin: 0 }}>Real size: {distance(prepared.size.x, 'metric-m')} × {distance(prepared.size.y, 'metric-m')} × {distance(prepared.size.z, 'metric-m')}</p>}
              {prepared.usdzUrl && caps.quickLook && (
                <a rel="ar" href={prepared.usdzUrl} className="btn depth">
                  <img src={scan.thumbnailUrl || '/icons/icon-192.png'} alt="" style={{ width: 0, height: 0, opacity: 0 }} />
                  <Icon name="ar" /> Open in AR Quick Look
                </a>
              )}
              {caps.webxr && !caps.ios && (
                <button className="btn depth" onClick={startXR} disabled={inSession}><Icon name="ar" /> Start AR session</button>
              )}
              <div className="row wrap">
                {prepared.usdzUrl && <a className="btn secondary small" href={prepared.usdzUrl} download={`${scan.title}.usdz`}><Icon name="download" /> USDZ</a>}
                <a className="btn secondary small" href={prepared.glbUrl} download={`${scan.title}.glb`}><Icon name="download" /> GLB</a>
                <button className="btn ghost small" onClick={() => setPrepared(null)}>Rebuild</button>
              </div>
            </div>
          )}
          <p className="tiny muted" style={{ margin: 0 }}>
            {data?.files?.some((f) => f.kind === 'mesh') ? 'AR uses the scan’s surface mesh.' : 'Point clouds are turned into a coloured voxel model for AR, because AR viewers need surfaces.'}
          </p>
        </div>
      </div>

      {/* DOM overlay shown inside the WebXR session */}
      <div ref={overlayRef} style={{ display: inSession ? 'block' : 'none', position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 200 }}>
        <div style={{ position: 'absolute', left: 16, right: 16, bottom: 'calc(24px + env(safe-area-inset-bottom))', display: 'flex', justifyContent: 'space-between', alignItems: 'center', pointerEvents: 'auto' }}>
          <span className="measure-hint">{placed ? 'Tap again to move it' : 'Move your phone to find the floor, then tap'}</span>
          <button className="btn" onClick={() => endRef.current?.()}>Exit AR</button>
        </div>
      </div>
    </>
  );
}

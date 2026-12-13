// M1 substitute – camera capture. Two modes until the LiDAR iOS app is added:
//   360° object   walk around an object; many views are fused into one closed 3D model (default)
//   Single photo  one photo → AI model of the object, or a depth relief of the whole scene
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHead, Segmented } from '../components/UI.jsx';
import OrbitCapture from './capture/OrbitCapture.jsx';
import PhotoCapture from './capture/PhotoCapture.jsx';

const KEY = 'voxa.captureMode';
const readMode = () => { try { return localStorage.getItem(KEY) === 'photo' ? 'photo' : 'orbit'; } catch { return 'orbit'; } };

export default function Capture() {
  const [params] = useSearchParams();
  const asked = params.get('mode');
  const [mode, setMode] = useState(() => (asked === 'photo' || asked === 'orbit' ? asked : readMode()));
  const choose = (m) => { setMode(m); try { localStorage.setItem(KEY, m); } catch { /* private mode */ } };
  return (
    <>
      <PageHead
        title="New capture"
        sub={mode === 'orbit'
          ? 'Walk around an object. Voxa takes photos from every side and AI builds a clean 3D model of just that object.'
          : 'Photograph an object and AI builds a complete 3D model of it, or switch to Whole scene for a room corner.'}
      />
      <div className="capture-modes">
        <Segmented label="Capture mode" value={mode} onChange={choose}
          options={[{ value: 'orbit', label: '360° object' }, { value: 'photo', label: 'Single photo' }]} />
      </div>
      {mode === 'orbit' ? <OrbitCapture key="orbit" /> : <PhotoCapture key="photo" />}
    </>
  );
}

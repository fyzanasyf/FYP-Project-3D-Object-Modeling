// M1 substitute – camera capture. Two modes until the LiDAR iOS app is added:
//   360° object   walk around an object; many views are fused into one closed 3D model (default)
//   Single photo  one photo → monocular depth relief (good for room corners and scenes)
import { useState } from 'react';
import { PageHead, Segmented } from '../components/UI.jsx';
import OrbitCapture from './capture/OrbitCapture.jsx';
import PhotoCapture from './capture/PhotoCapture.jsx';

const KEY = 'voxa.captureMode';
const readMode = () => { try { return localStorage.getItem(KEY) === 'photo' ? 'photo' : 'orbit'; } catch { return 'orbit'; } };

export default function Capture() {
  const [mode, setMode] = useState(readMode);
  const choose = (m) => { setMode(m); try { localStorage.setItem(KEY, m); } catch { /* private mode */ } };
  return (
    <>
      <PageHead
        title="New capture"
        sub={mode === 'orbit'
          ? 'Walk around an object. Voxa takes photos from every side, cuts the object out with AI and builds a complete 3D model.'
          : 'Photograph a corner of a room or a scene. Voxa estimates depth from the single photo and builds a 3D relief.'}
      />
      <div className="capture-modes">
        <Segmented label="Capture mode" value={mode} onChange={choose}
          options={[{ value: 'orbit', label: '360° object' }, { value: 'photo', label: 'Single photo' }]} />
      </div>
      {mode === 'orbit' ? <OrbitCapture key="orbit" /> : <PhotoCapture key="photo" />}
    </>
  );
}

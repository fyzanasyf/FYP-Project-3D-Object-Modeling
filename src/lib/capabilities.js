// Device capability checks shown on the profile page and used by the AR module (M9).
export const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

export function supportsQuickLook() {
  const a = document.createElement('a');
  return !!(a.relList && a.relList.supports && a.relList.supports('ar'));
}

export async function supportsWebXRAR() {
  try { return !!(navigator.xr && (await navigator.xr.isSessionSupported('immersive-ar'))); } catch { return false; }
}

export async function capabilityReport() {
  return {
    camera: !!navigator.mediaDevices?.getUserMedia,
    webgpu: !!navigator.gpu,
    webxrAR: await supportsWebXRAR(),
    quickLook: supportsQuickLook(),
    secureContext: window.isSecureContext,
    standalone: isStandalone(),
    ios: isIOS(),
    lidar: false, // the browser cannot read LiDAR depth; planned through the companion iOS app (M1)
  };
}

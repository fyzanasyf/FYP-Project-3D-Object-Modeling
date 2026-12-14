// Slowly turning point cloud coloured by view-space depth with the Voxa palette (frost → ink).
// Shows what the app does before the user reads a word.
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { generateDemoRoom } from '../lib/processing/synthetic.js';
import { isSmooth, renderPixelRatio } from '../lib/effects.js';

const vert = `
  uniform float uSize; uniform float uNear; uniform float uFar;
  varying float vDepth;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vDepth = clamp((-mv.z - uNear) / (uFar - uNear), 0.0, 1.0);
    gl_PointSize = uSize * (3.0 / -mv.z);
    gl_Position = projectionMatrix * mv;
  }`;
const frag = `
  varying float vDepth;
  vec3 ramp(float t) {
    // near → far: #FFFFFF → #F0F5F7 → #B8D0DE → #7394AC → #4A6680
    vec3 c0 = vec3(1.0, 1.0, 1.0); vec3 c1 = vec3(0.941, 0.961, 0.969);
    vec3 c2 = vec3(0.722, 0.816, 0.871); vec3 c3 = vec3(0.451, 0.580, 0.675); vec3 c4 = vec3(0.290, 0.400, 0.502);
    if (t < 0.25) return mix(c0, c1, t / 0.25);
    if (t < 0.5) return mix(c1, c2, (t - 0.25) / 0.25);
    if (t < 0.75) return mix(c2, c3, (t - 0.5) / 0.25);
    return mix(c3, c4, (t - 0.75) / 0.25);
  }
  void main() {
    vec2 d = gl_PointCoord - 0.5;
    if (dot(d, d) > 0.25) discard;
    gl_FragColor = vec4(ramp(vDepth), 1.0);
  }`;

// The demo room is generated once per session: rebuilding it on every visit to Home blocked the
// main thread for a noticeable moment on slower phones.
const roomCache = new Map();
function roomPoints(points) {
  if (roomCache.has(points)) return roomCache.get(points);
  const room = generateDemoRoom({ points, seed: 11, noise: 0.006 });
  // open the room towards the camera: drop the front wall and ceiling
  const keep = [];
  for (let i = 0; i < room.positions.length; i += 3) {
    const y = room.positions[i + 1], z = room.positions[i + 2];
    if (z > 1.65 || y > 2.55) continue;
    keep.push(room.positions[i], room.positions[i + 1] - 1.1, room.positions[i + 2]);
  }
  const arr = new Float32Array(keep);
  roomCache.set(points, arr);
  return arr;
}

export default function DepthHero({ className = '', points = 26000 }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    // Smooth mode (Android, low-memory devices): fewer points, lower resolution, 30 fps, no MSAA
    const smooth = isSmooth();
    const renderer = new THREE.WebGLRenderer({ antialias: !smooth, alpha: true, powerPreference: 'low-power' });
    renderer.setPixelRatio(smooth ? Math.min(window.devicePixelRatio || 1, 1.25) : renderPixelRatio());
    renderer.setClearColor(0x000000, 0); // transparent: the aurora behind shows through
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 50);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(roomPoints(smooth ? Math.round(points * 0.55) : points), 3));
    const mat = new THREE.ShaderMaterial({
      vertexShader: vert, fragmentShader: frag,
      uniforms: { uSize: { value: (smooth ? 5.2 : 4.4) * renderer.getPixelRatio() }, uNear: { value: 3.2 }, uFar: { value: 8.5 } },
    });
    const cloud = new THREE.Points(geo, mat);
    const pivot = new THREE.Group();
    pivot.add(cloud);
    scene.add(pivot);
    camera.position.set(0, 2.1, 6.2);
    camera.lookAt(0, -0.2, 0);

    const resize = () => {
      const w = el.clientWidth || 1, h = el.clientHeight || 1;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      camera.aspect = w / h;
      const portrait = w / h < 0.8;
      camera.position.set(0, portrait ? 2.4 : 2.1, portrait ? 9.0 : 6.2);
      camera.lookAt(0, portrait ? -1.0 : -0.2, 0);
      camera.updateProjectionMatrix();
    };
    // resizing clears the canvas, so redraw straight away when the loop is paused
    const ro = new ResizeObserver(() => { resize(); if (!raf) draw(); });
    ro.observe(el);
    resize();
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0, t = 0.6, last = 0, visible = true;
    const frameMs = smooth ? 33 : 0; // 30 fps is plenty for a slow turn
    const draw = () => { pivot.rotation.y = Math.sin(t) * 0.55 + 0.35; renderer.render(scene, camera); };
    const loop = (now) => {
      raf = 0;
      if (!visible || reduce) return; // paused off screen; with reduced motion one still frame is enough
      raf = requestAnimationFrame(loop);
      if (last && now - last < frameMs) return;
      const dt = last ? Math.min(now - last, 100) : 16.7;
      last = now;
      t += 0.0022 * (dt / 16.7);
      draw();
    };
    // Stop rendering while the hero is scrolled out of view
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible && !raf) { last = 0; raf = requestAnimationFrame(loop); }
    });
    io.observe(el);
    draw();
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      geo.dispose(); mat.dispose(); renderer.dispose();
      renderer.domElement.remove();
    };
  }, [points]);
  return <div ref={ref} className={className} style={{ position: 'absolute', inset: 0 }} />;
}

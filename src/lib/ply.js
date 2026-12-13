// PLY reader / writer used by the processing worker (M4) and the camera capture (M1 substitute).
// Supports ascii, binary_little_endian and binary_big_endian, vertex colours, normals,
// an optional per-vertex `label` (semantic class) and polygon faces.
import { extractPlyHeaderText, parsePlyHeader, PLY_TYPE_SIZES, getHeaderComment } from '../../shared/validation.js';

const READERS = {
  char: (dv, o, le) => dv.getInt8(o), int8: (dv, o, le) => dv.getInt8(o),
  uchar: (dv, o) => dv.getUint8(o), uint8: (dv, o) => dv.getUint8(o),
  short: (dv, o, le) => dv.getInt16(o, le), int16: (dv, o, le) => dv.getInt16(o, le),
  ushort: (dv, o, le) => dv.getUint16(o, le), uint16: (dv, o, le) => dv.getUint16(o, le),
  int: (dv, o, le) => dv.getInt32(o, le), int32: (dv, o, le) => dv.getInt32(o, le),
  uint: (dv, o, le) => dv.getUint32(o, le), uint32: (dv, o, le) => dv.getUint32(o, le),
  float: (dv, o, le) => dv.getFloat32(o, le), float32: (dv, o, le) => dv.getFloat32(o, le),
  double: (dv, o, le) => dv.getFloat64(o, le), float64: (dv, o, le) => dv.getFloat64(o, le),
};

const isFloatType = (t) => t === 'float' || t === 'float32' || t === 'double' || t === 'float64';

/**
 * Parses a PLY file.
 * @param {ArrayBuffer} buffer
 * @param {(p:number)=>void} [onProgress] 0..1
 */
export function parsePLY(buffer, onProgress) {
  const bytes = new Uint8Array(buffer);
  const h = extractPlyHeaderText(bytes);
  if (!h) throw new Error('No PLY header found (missing end_header).');
  const header = parsePlyHeader(h.text);
  const vertexEl = header.elements.find((e) => e.name === 'vertex');
  if (!vertexEl) throw new Error('PLY has no vertex element.');
  const n = vertexEl.count;
  const props = vertexEl.properties;
  const idx = (name) => props.findIndex((p) => p.name === name);
  const ix = idx('x'), iy = idx('y'), iz = idx('z');
  if (ix < 0 || iy < 0 || iz < 0) throw new Error('Vertices are missing x, y or z.');
  const ir = idx('red') >= 0 ? idx('red') : idx('r');
  const ig = idx('green') >= 0 ? idx('green') : idx('g');
  const ib = idx('blue') >= 0 ? idx('blue') : idx('b');
  const hasColor = ir >= 0 && ig >= 0 && ib >= 0;
  const inx = idx('nx'), iny = idx('ny'), inz = idx('nz');
  const hasNormals = inx >= 0 && iny >= 0 && inz >= 0;
  const il = idx('label');
  const colorIsFloat = hasColor && isFloatType(props[ir].type);

  const positions = new Float32Array(n * 3);
  const colors = hasColor ? new Uint8Array(n * 3) : null;
  const normals = hasNormals ? new Float32Array(n * 3) : null;
  const labels = il >= 0 ? new Uint8Array(n) : null;
  let faces = null;

  const vals = new Float64Array(props.length);
  const store = (i) => {
    positions[i * 3] = vals[ix]; positions[i * 3 + 1] = vals[iy]; positions[i * 3 + 2] = vals[iz];
    if (colors) {
      const s = colorIsFloat ? 255 : 1;
      colors[i * 3] = Math.max(0, Math.min(255, vals[ir] * s));
      colors[i * 3 + 1] = Math.max(0, Math.min(255, vals[ig] * s));
      colors[i * 3 + 2] = Math.max(0, Math.min(255, vals[ib] * s));
    }
    if (normals) { normals[i * 3] = vals[inx]; normals[i * 3 + 1] = vals[iny]; normals[i * 3 + 2] = vals[inz]; }
    if (labels) labels[i] = vals[il];
  };

  const faceList = [];
  const progressEvery = Math.max(1, Math.floor(n / 50));

  if (header.format === 'ascii') {
    const text = new TextDecoder().decode(bytes.subarray(h.byteLength));
    const tokens = text.split(/\s+/);
    let t = 0;
    while (t < tokens.length && tokens[t] === '') t++;
    for (const el of header.elements) {
      for (let i = 0; i < el.count; i++) {
        if (el === vertexEl) {
          for (let p = 0; p < props.length; p++) {
            if (props[p].isList) { const c = +tokens[t++]; t += c; vals[p] = 0; } else vals[p] = +tokens[t++];
          }
          store(i);
          if (onProgress && i % progressEvery === 0) onProgress(i / n);
        } else {
          for (const p of el.properties) {
            if (p.isList) {
              const c = +tokens[t++];
              if (el.name === 'face' && (p.name === 'vertex_indices' || p.name === 'vertex_index')) {
                const poly = [];
                for (let k = 0; k < c; k++) poly.push(+tokens[t++]);
                for (let k = 1; k < c - 1; k++) faceList.push(poly[0], poly[k], poly[k + 1]);
              } else t += c;
            } else t++;
          }
        }
      }
    }
  } else {
    const le = header.format === 'binary_little_endian';
    const dv = new DataView(buffer);
    let o = h.byteLength;
    for (const el of header.elements) {
      const elProps = el.properties;
      const fixed = !elProps.some((p) => p.isList);
      if (el === vertexEl) {
        const readers = elProps.map((p) => (p.isList ? null : READERS[p.type]));
        const sizes = elProps.map((p) => (p.isList ? 0 : PLY_TYPE_SIZES[p.type]));
        for (let i = 0; i < el.count; i++) {
          for (let p = 0; p < elProps.length; p++) {
            const prop = elProps[p];
            if (prop.isList) {
              const c = READERS[prop.countType](dv, o, le); o += PLY_TYPE_SIZES[prop.countType];
              o += c * PLY_TYPE_SIZES[prop.itemType]; vals[p] = 0;
            } else { vals[p] = readers[p](dv, o, le); o += sizes[p]; }
          }
          store(i);
          if (onProgress && i % progressEvery === 0) onProgress(i / n);
        }
      } else if (fixed) {
        o += el.count * elProps.reduce((s, p) => s + PLY_TYPE_SIZES[p.type], 0);
      } else {
        for (let i = 0; i < el.count; i++) {
          for (const p of elProps) {
            if (p.isList) {
              const c = READERS[p.countType](dv, o, le); o += PLY_TYPE_SIZES[p.countType];
              const isz = PLY_TYPE_SIZES[p.itemType];
              if (el.name === 'face' && (p.name === 'vertex_indices' || p.name === 'vertex_index')) {
                const rd = READERS[p.itemType];
                const first = rd(dv, o, le);
                let prev = rd(dv, o + isz, le);
                for (let k = 2; k < c; k++) {
                  const cur = rd(dv, o + k * isz, le);
                  faceList.push(first, prev, cur);
                  prev = cur;
                }
              }
              o += c * isz;
            } else o += PLY_TYPE_SIZES[p.type];
          }
        }
      }
      if (o > buffer.byteLength) throw new Error('PLY body is shorter than the header describes (truncated file).');
    }
  }
  if (faceList.length) faces = Uint32Array.from(faceList);
  const classesRaw = getHeaderComment(header, 'voxa_classes');
  return {
    header,
    count: n,
    positions,
    colors,
    normals,
    labels,
    faces,
    classes: classesRaw ? classesRaw.split('|') : null,
  };
}

/**
 * Writes a binary little-endian PLY.
 * @param {{positions:Float32Array, colors?:Uint8Array, labels?:Uint8Array, faces?:Uint32Array, comments?:string[]}} data
 */
export function writePLY({ positions, colors, labels, faces, comments = [] }) {
  const n = positions.length / 3;
  const nf = faces ? faces.length / 3 : 0;
  let header = 'ply\nformat binary_little_endian 1.0\n';
  for (const c of comments) header += `comment ${String(c).replace(/\n/g, ' ')}\n`;
  header += `element vertex ${n}\nproperty float x\nproperty float y\nproperty float z\n`;
  if (colors) header += 'property uchar red\nproperty uchar green\nproperty uchar blue\n';
  if (labels) header += 'property uchar label\n';
  if (nf) header += `element face ${nf}\nproperty list uchar int vertex_indices\n`;
  header += 'end_header\n';
  const headerBytes = new TextEncoder().encode(header);
  const stride = 12 + (colors ? 3 : 0) + (labels ? 1 : 0);
  const total = headerBytes.length + n * stride + nf * 13;
  const out = new ArrayBuffer(total);
  const u8 = new Uint8Array(out);
  u8.set(headerBytes, 0);
  const dv = new DataView(out);
  let o = headerBytes.length;
  for (let i = 0; i < n; i++) {
    dv.setFloat32(o, positions[i * 3], true);
    dv.setFloat32(o + 4, positions[i * 3 + 1], true);
    dv.setFloat32(o + 8, positions[i * 3 + 2], true);
    o += 12;
    if (colors) { u8[o] = colors[i * 3]; u8[o + 1] = colors[i * 3 + 1]; u8[o + 2] = colors[i * 3 + 2]; o += 3; }
    if (labels) { u8[o] = labels[i]; o += 1; }
  }
  for (let f = 0; f < nf; f++) {
    u8[o] = 3;
    dv.setInt32(o + 1, faces[f * 3], true);
    dv.setInt32(o + 5, faces[f * 3 + 1], true);
    dv.setInt32(o + 9, faces[f * 3 + 2], true);
    o += 13;
  }
  return out;
}

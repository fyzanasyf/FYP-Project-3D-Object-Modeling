// Shared validation rules (M3 – Data Validation Module).
// Imported by both the browser (pre-upload checks) and the API (server-side re-checks),
// so the two always agree on what a valid scan is.

export const MAX_UPLOAD_MB = 200;
export const ALLOWED_UNITS = ['m', 'cm', 'mm'];
export const ALLOWED_UP_AXES = ['y', 'z'];
export const ALLOWED_SOURCES = ['camera', 'upload', 'ios-app', 'demo'];
export const PLY_FORMATS = ['ascii', 'binary_little_endian', 'binary_big_endian'];

export const PLY_TYPE_SIZES = {
  char: 1, int8: 1, uchar: 1, uint8: 1,
  short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4,
  float: 4, float32: 4, double: 8, float64: 8,
};

/** Extracts the header text from the first bytes of a PLY file. Returns null if no end_header. */
export function extractPlyHeaderText(bytes) {
  const max = Math.min(bytes.length, 64 * 1024);
  let text = '';
  for (let i = 0; i < max; i++) text += String.fromCharCode(bytes[i]);
  const idx = text.indexOf('end_header');
  if (idx === -1) return null;
  // header ends at the newline after end_header
  let end = idx + 'end_header'.length;
  if (text[end] === '\r') end++;
  if (text[end] === '\n') end++;
  return { text: text.slice(0, end), byteLength: end };
}

/** Parses a PLY header string into a structured description. Throws on malformed headers. */
export function parsePlyHeader(headerText) {
  const lines = headerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== 'ply') throw new Error('File does not start with the "ply" magic line.');
  const header = { format: null, version: null, elements: [], comments: [], objInfo: [] };
  let current = null;
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(/\s+/);
    const kw = parts[0];
    if (kw === 'format') {
      header.format = parts[1];
      header.version = parts[2];
    } else if (kw === 'comment') {
      header.comments.push(lines[i].slice(8));
    } else if (kw === 'obj_info') {
      header.objInfo.push(lines[i].slice(9));
    } else if (kw === 'element') {
      current = { name: parts[1], count: parseInt(parts[2], 10), properties: [] };
      if (!Number.isFinite(current.count) || current.count < 0) throw new Error(`Invalid count for element "${parts[1]}".`);
      header.elements.push(current);
    } else if (kw === 'property') {
      if (!current) throw new Error('Property declared before any element.');
      if (parts[1] === 'list') {
        current.properties.push({ name: parts[4], isList: true, countType: parts[2], itemType: parts[3] });
      } else {
        current.properties.push({ name: parts[2], isList: false, type: parts[1] });
      }
    } else if (kw === 'end_header') {
      break;
    } else {
      throw new Error(`Unknown header keyword "${kw}".`);
    }
  }
  return header;
}

/** Reads a "comment key value" style entry from the header comments. */
export function getHeaderComment(header, key) {
  const c = header.comments.find((x) => x.startsWith(key + ' '));
  return c ? c.slice(key.length + 1).trim() : null;
}

function check(key, label, ok, message) {
  return { key, label, ok: !!ok, message: message || '' };
}

/**
 * Validates PLY structure from the header (and optionally the total file size).
 * Returns an array of check results.
 */
export function validatePlyHeader(headerText, { fileSize, headerByteLength } = {}) {
  const checks = [];
  let header;
  try {
    header = parsePlyHeader(headerText);
    checks.push(check('ply-magic', 'PLY header is readable', true, `${header.elements.length} element(s) declared`));
  } catch (e) {
    checks.push(check('ply-magic', 'PLY header is readable', false, e.message));
    return { checks, header: null };
  }

  checks.push(check('ply-format', 'Supported PLY encoding',
    PLY_FORMATS.includes(header.format),
    PLY_FORMATS.includes(header.format) ? `${header.format} ${header.version || ''}`.trim() : `Unsupported format "${header.format}"`));

  const vertex = header.elements.find((e) => e.name === 'vertex');
  checks.push(check('ply-vertex', 'Has a vertex element', !!vertex && vertex.count > 0,
    vertex ? `${vertex.count.toLocaleString()} vertices` : 'No "vertex" element found'));

  if (vertex) {
    const names = vertex.properties.map((p) => p.name);
    const hasXYZ = ['x', 'y', 'z'].every((n) => names.includes(n));
    checks.push(check('ply-xyz', 'Vertices have x, y, z', hasXYZ, hasXYZ ? 'Coordinates present' : 'Missing one of x, y, z'));
    const unknownTypes = vertex.properties.filter((p) => !p.isList && !PLY_TYPE_SIZES[p.type]);
    checks.push(check('ply-types', 'Property types are valid', unknownTypes.length === 0,
      unknownTypes.length ? `Unknown types: ${unknownTypes.map((p) => p.type).join(', ')}` : 'All types recognised'));
    const hasColor = ['red', 'green', 'blue'].every((n) => names.includes(n));
    checks.push(check('ply-color', 'Colour channels', true, hasColor ? 'RGB colour present' : 'No colour (points will be shaded)'));

    // Size consistency for binary files where vertex is the first element and has no list properties
    if (header.format !== 'ascii' && fileSize && headerByteLength && !vertex.properties.some((p) => p.isList)) {
      const stride = vertex.properties.reduce((s, p) => s + PLY_TYPE_SIZES[p.type], 0);
      const expectedMin = headerByteLength + stride * vertex.count;
      const ok = fileSize >= expectedMin;
      checks.push(check('ply-size', 'File size matches header', ok,
        ok ? `${(fileSize / 1048576).toFixed(2)} MB, ${stride} bytes per vertex` : `File is truncated: expected at least ${expectedMin} bytes, got ${fileSize}`));
    }
  }
  return { checks, header };
}

/** Validates the scan metadata object (units, axis, source, dates). */
export function validateMetadata(meta = {}) {
  const checks = [];
  checks.push(check('meta-object', 'Metadata is an object', meta && typeof meta === 'object' && !Array.isArray(meta)));
  checks.push(check('meta-units', 'Units are valid', ALLOWED_UNITS.includes(meta.units),
    ALLOWED_UNITS.includes(meta.units) ? `Units: ${meta.units}` : `Units must be one of ${ALLOWED_UNITS.join(', ')}`));
  checks.push(check('meta-axis', 'Up axis is valid', ALLOWED_UP_AXES.includes(meta.upAxis),
    ALLOWED_UP_AXES.includes(meta.upAxis) ? `Up axis: ${meta.upAxis.toUpperCase()}` : 'Up axis must be y or z'));
  if (meta.capturedAt !== undefined && meta.capturedAt !== null && meta.capturedAt !== '') {
    const d = new Date(meta.capturedAt);
    checks.push(check('meta-date', 'Capture date is valid', !isNaN(d.getTime()), isNaN(d.getTime()) ? 'Could not read capture date' : d.toISOString().slice(0, 10)));
  }
  if (meta.device !== undefined) {
    const ok = typeof meta.device === 'string' && meta.device.length <= 120;
    checks.push(check('meta-device', 'Device name is valid', ok, ok ? meta.device || 'Not specified' : 'Device must be text under 120 characters'));
  }
  return checks;
}

export function validateChecksum(checksum) {
  const ok = checksum && checksum.algorithm === 'SHA-256' && /^[a-f0-9]{64}$/.test(checksum.value || '');
  return [check('checksum', 'SHA-256 checksum computed', ok, ok ? checksum.value.slice(0, 16) + '…' : 'Missing or malformed checksum')];
}

export function validateFileBasics(name, size) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return [
    check('file-ext', 'File type is .ply', ext === 'ply', ext === 'ply' ? name : `".${ext}" files are not supported yet. Export your scan as PLY.`),
    check('file-size', `Under ${MAX_UPLOAD_MB} MB`, size > 0 && size <= MAX_UPLOAD_MB * 1048576,
      size > 0 ? `${(size / 1048576).toFixed(2)} MB` : 'File is empty'),
  ];
}

export const allPassed = (checks) => checks.every((c) => c.ok);

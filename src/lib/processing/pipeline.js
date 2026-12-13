// M4 + M11/M12/M13 processing pipeline. Pure JS: runs in the Web Worker and in Node tests.
import { parsePLY } from '../ply.js';
import {
  normalizeFrame, cleanInvalidAndFlyers, autoVoxelSize, voxelDownsample, voxelOutlierFilter,
  computeStats, meshSurfaceArea, countOf,
} from './core.js';
import { analyzeScene, measurementSuggestions } from './scene.js';
import { summarizeClasses } from './labels.js';
import { getHeaderComment } from '../../../shared/validation.js';



/**
 * Runs the full pipeline on a PLY buffer.
 * @param {ArrayBuffer} buffer
 * @param {object} metadata  { units, upAxis }
 * @param {object} options   { maxPoints, segment, detect, suggest, existingDetections, removeOutliers }
 * @param {(key:string, progress:number, message?:string)=>void} stage
 */
export function runPipeline(buffer, metadata = {}, options = {}, stage = () => {}) {
const t0 = performance.now();
  // 1. Parse
  stage('parse', 0, 'Reading PLY');
  const parsed = parsePLY(buffer, (p) => stage('parse', p));
  const originalCount = parsed.count;
  stage('parse', 1, `${originalCount.toLocaleString()} points read`);

  // 2. Clean: units → metres, Y-up, remove invalid points and far flyers
  stage('clean', 0, 'Normalising units and axes');
  let cloud = { positions: parsed.positions, colors: parsed.colors, labels: parsed.labels, normals: parsed.normals };
  normalizeFrame(cloud, { units: metadata.units || 'm', upAxis: metadata.upAxis || 'y' });
  const meshPositions = parsed.faces ? parsed.positions.slice() : null;
  const cleaned = cleanInvalidAndFlyers(cloud);
  cloud = cleaned.cloud;
  stage('clean', 1, `Removed ${cleaned.invalid} invalid and ${cleaned.flyers} far-away points`);

  // 3. Downsample
  stage('downsample', 0, 'Choosing voxel size');
  const maxPoints = options.maxPoints || 120000;
  const before = countOf(cloud);
  // Two different sizes: the voxel that brings a big cloud down to the point budget, and, for clouds
  // already under the budget (camera captures), the typical point spacing (about two points per voxel).
  // Searching for "≤ before" cells on a small cloud would shrink the voxel to its lower bound and make
  // every point look isolated to the outlier filter.
  const needsDownsample = before > maxPoints * 0.98 || options.forceDownsample;
  const voxel = needsDownsample
    ? autoVoxelSize(cloud.positions, Math.min(maxPoints, before))
    : autoVoxelSize(cloud.positions, Math.max(50, Math.floor(before / 2)));
  if (needsDownsample) cloud = voxelDownsample(cloud, voxel);
  stage('downsample', 1, `${countOf(cloud).toLocaleString()} points, voxel ${(voxel * 100).toFixed(2)} cm`);

  // 4. Outlier removal (voxel neighbourhood)
  stage('outliers', 0, 'Removing isolated points');
  let removedOutliers = 0;
  if (options.removeOutliers !== false && countOf(cloud) > 500) {
    const r = voxelOutlierFilter(cloud, voxel * 1.5, options.minNeighbors ?? 2);
    cloud = r.cloud; removedOutliers = r.removed;
  }
  stage('outliers', 1, `Removed ${removedOutliers.toLocaleString()} isolated points`);

  // 5. Stats
  stage('stats', 0.5, 'Computing statistics');
  const stats = computeStats(cloud, {
    originalPointCount: originalCount,
    removedInvalid: cleaned.invalid,
    removedFlyers: cleaned.flyers,
    removedOutliers,
    voxelSize: +voxel.toFixed(5),
    faces: parsed.faces ? parsed.faces.length / 3 : 0,
    meshSurfaceArea: parsed.faces && meshPositions ? +meshSurfaceArea(meshPositions, parsed.faces).toFixed(4) : null,
    units: 'm',
    sourceUnits: metadata.units || 'm',
    sourceUpAxis: metadata.upAxis || 'y',
    format: parsed.header.format,
  });
  stage('stats', 1, `${stats.dimensions.x.toFixed(2)} × ${stats.dimensions.y.toFixed(2)} × ${stats.dimensions.z.toFixed(2)} m`);

  // 6–8. AI
  let labels = cloud.labels, classes = parsed.classes, segmentation = null, detections = options.existingDetections || [];
  let scene = null;
  const wantGeo = options.segment !== false || options.detect !== false;
  if (wantGeo) {
    stage('segment', 0, 'Analysing scene geometry');
    scene = analyzeScene(cloud.positions, {
      voxel, segment: true, detect: true,
      onProgress: (p, m) => stage('segment', p * 0.95, m),
    });
  }
  if (labels && classes) {
    segmentation = {
      method: 'pretrained-2d-lifted',
      model: getHeaderComment(parsed.header, 'voxa_seg_model') || 'SegFormer-B0 (ADE20K)',
      classes: summarizeClasses(labels, classes),
      note: getHeaderComment(parsed.header, 'voxa_seg_note') || 'Labels from a pretrained 2D segmentation network, projected onto 3D points through the depth map.',
    };
    stage('segment', 1, `${classes.length - 1} classes from the capture model`);
  } else if (scene && options.segment !== false) {
    labels = scene.labels; classes = scene.classes;
    segmentation = {
      method: 'geometric-baseline',
      model: 'RANSAC planes + voxel clustering',
      classes: summarizeClasses(labels, classes),
      planes: scene.planes,
      isRoom: scene.isRoom,
      note: 'No pretrained 3D network ran on this scan. Labels come from plane fitting and clustering. A pretrained 3D network can be plugged in later (see docs/AI_SERVICE.md).',
    };
    stage('segment', 1, `${scene.planes.length} planes found`);
  } else {
    labels = null; classes = null;
    stage('segment', 1, 'Skipped');
  }

  stage('detect', 0, 'Detecting objects');
  if (!detections.length && scene && options.detect !== false) detections = scene.detections;
  stage('detect', 1, `${detections.length} object${detections.length === 1 ? '' : 's'}`);

  stage('suggest', 0.5, 'Estimating dimensions');
  const suggestions = options.suggest === false ? [] : measurementSuggestions(cloud.positions, scene, detections);
  stage('suggest', 1, `${suggestions.length} suggestions`);

  stats.processingMs = Math.round(performance.now() - t0);
  const transfer = [cloud.positions.buffer];
  if (cloud.colors) transfer.push(cloud.colors.buffer);
  if (labels) transfer.push(labels.buffer);
  let mesh = null;
  if (parsed.faces && meshPositions && parsed.count <= 600000) {
    mesh = { positions: meshPositions, faces: parsed.faces, colors: parsed.colors && parsed.colors.length === meshPositions.length ? parsed.colors : null };
    transfer.push(meshPositions.buffer, parsed.faces.buffer);
    if (mesh.colors && !transfer.includes(mesh.colors.buffer)) transfer.push(mesh.colors.buffer);
  }
  return {
    positions: cloud.positions, colors: cloud.colors, labels, classes, stats,
    segmentation, detections, suggestions, mesh,
    transfer: transfer.filter((b, i, a) => a.indexOf(b) === i),
  };
}

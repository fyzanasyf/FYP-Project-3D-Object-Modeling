import mongoose from 'mongoose';
const { Schema } = mongoose;

const CheckSchema = new Schema({ key: String, label: String, ok: Boolean, message: String }, { _id: false });

const ScanSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', maxlength: 2000 },
    tags: [{ type: String, maxlength: 40 }],
    source: { type: String, enum: ['camera', 'upload', 'ios-app', 'demo'], required: true },
    status: { type: String, enum: ['uploaded', 'validated', 'processing', 'ready', 'failed'], default: 'uploaded', index: true },
    metadata: {
      device: { type: String, default: '' },
      units: { type: String, enum: ['m', 'cm', 'mm'], default: 'm' },
      upAxis: { type: String, enum: ['y', 'z'], default: 'y' },
      capturedAt: Date,
      captureMode: { type: String, default: 'file' }, // lidar | camera-360 | ai-image-to-3d | camera-depth | demo-scan | file | synthetic
      scaleSource: { type: String, enum: ['lidar', 'estimated', 'unknown', 'synthetic', 'photogrammetry'], default: 'unknown' },
      fovDeg: Number,
      subjectDistance: Number,
      originalPointCount: Number,
      hasColor: Boolean,
      hasFaces: Boolean,
      hasLabels: Boolean,
      format: String,
      extra: Schema.Types.Mixed,
    },
    validation: {
      passed: { type: Boolean, default: false },
      checks: [CheckSchema],
      checksum: {
        algorithm: { type: String, default: 'SHA-256' },
        value: String,
        verified: { type: Boolean, default: false },
        verifiedAt: Date,
      },
      validatedAt: Date,
    },
    stats: { type: Schema.Types.Mixed, default: null },
    ai: { type: Schema.Types.Mixed, default: null },
    scaleFactor: { type: Number, default: 1, min: 0.000001 },
    thumbnailUrl: { type: String, default: '' },
    storageBytes: { type: Number, default: 0 },
    lastJob: { type: Schema.Types.ObjectId, ref: 'ProcessingJob' },
  },
  { timestamps: true, minimize: false }
);

ScanSchema.index({ owner: 1, createdAt: -1 });
ScanSchema.index({ title: 'text', description: 'text', tags: 'text' });

export default mongoose.models.Scan || mongoose.model('Scan', ScanSchema);

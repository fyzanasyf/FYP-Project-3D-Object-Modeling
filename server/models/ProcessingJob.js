import mongoose from 'mongoose';
const { Schema } = mongoose;

const StageSchema = new Schema(
  {
    key: String,
    label: String,
    status: { type: String, enum: ['pending', 'running', 'done', 'skipped', 'failed'], default: 'pending' },
    startedAt: Date,
    finishedAt: Date,
    message: String,
  },
  { _id: false }
);

const ProcessingJobSchema = new Schema(
  {
    scan: { type: Schema.Types.ObjectId, ref: 'Scan', required: true, index: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: ['queued', 'running', 'completed', 'failed', 'cancelled'], default: 'queued' },
    stage: { type: String, default: '' },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    stages: [StageSchema],
    options: { type: Schema.Types.Mixed, default: {} },
    runner: { type: String, default: 'browser-worker' },
    error: { type: String, default: '' },
    log: [{ at: { type: Date, default: Date.now }, msg: String, _id: false }],
    startedAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);

export default mongoose.models.ProcessingJob || mongoose.model('ProcessingJob', ProcessingJobSchema);

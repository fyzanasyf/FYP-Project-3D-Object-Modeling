import mongoose from 'mongoose';
const { Schema } = mongoose;

// One AI image-to-3D request sent to the cloud provider (fal.ai) for a user. The provider's status and
// result URLs stay on the server, so the browser only ever polls this record by id.
const AiJobSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    provider: { type: String, default: 'fal' },
    model: String,
    requestId: String,
    statusUrl: String,
    responseUrl: String,
    views: Number,
    status: { type: String, enum: ['queued', 'running', 'completed', 'failed'], default: 'queued' },
    meshUrl: String,
    error: String,
  },
  { timestamps: true }
);
AiJobSchema.index({ owner: 1, createdAt: -1 });

export default mongoose.models.AiJob || mongoose.model('AiJob', AiJobSchema);

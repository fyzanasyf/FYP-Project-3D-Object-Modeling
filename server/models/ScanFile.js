import mongoose from 'mongoose';
const { Schema } = mongoose;

export const FILE_KINDS = ['raw', 'metadata', 'processed', 'mesh', 'labels', 'thumbnail', 'photo', 'usdz'];

const ScanFileSchema = new Schema(
  {
    scan: { type: Schema.Types.ObjectId, ref: 'Scan', required: true, index: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: FILE_KINDS, required: true },
    url: { type: String, required: true },
    pathname: { type: String, default: '' },
    storage: { type: String, enum: ['blob', 'local'], required: true },
    size: { type: Number, default: 0 },
    contentType: { type: String, default: 'application/octet-stream' },
    checksum: { type: String, default: '' },
  },
  { timestamps: true }
);

export default mongoose.models.ScanFile || mongoose.model('ScanFile', ScanFileSchema);

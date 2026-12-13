import mongoose from 'mongoose';
const { Schema } = mongoose;

const Point = { x: Number, y: Number, z: Number };

const MeasurementSchema = new Schema(
  {
    scan: { type: Schema.Types.ObjectId, ref: 'Scan', required: true, index: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    label: { type: String, default: 'Distance', maxlength: 80 },
    a: Point,
    b: Point,
    rawDistance: { type: Number, required: true }, // in model metres before scale calibration
    distance: { type: Number, required: true }, // metres after the scan's scale factor at save time
    source: { type: String, enum: ['manual', 'ai'], default: 'manual' },
    note: { type: String, default: '', maxlength: 400 },
  },
  { timestamps: true }
);

export default mongoose.models.Measurement || mongoose.model('Measurement', MeasurementSchema);

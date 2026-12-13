import mongoose from 'mongoose';

const UserSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, maxlength: 160 },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['user', 'admin'], default: 'user' },
    preferences: {
      maxPoints: { type: Number, default: 120000, min: 10000, max: 600000 },
      units: { type: String, enum: ['metric-m', 'metric-cm'], default: 'metric-cm' },
      aiDevice: { type: String, enum: ['auto', 'webgpu', 'wasm'], default: 'auto' },
    },
  },
  { timestamps: true }
);

UserSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.passwordHash;
    delete ret.__v;
    return ret;
  },
});

export default mongoose.models.User || mongoose.model('User', UserSchema);

import mongoose from 'mongoose';
import { httpError } from './lib/http.js';

// Serverless functions are reused between requests, so the connection is cached globally.
const cached = globalThis.__voxaMongo || (globalThis.__voxaMongo = { conn: null, promise: null });

export async function connectDB() {
  if (cached.conn && mongoose.connection.readyState === 1) return cached.conn;
  const uri = process.env.MONGODB_URI;
  if (!uri) throw httpError(500, 'MONGODB_URI is not set. Add your MongoDB Atlas connection string to the environment variables.');
  if (!cached.promise) {
    cached.promise = mongoose.connect(uri, {
      dbName: process.env.MONGODB_DB || 'voxa',
      bufferCommands: false,
      serverSelectionTimeoutMS: 8000,
      maxPoolSize: 5,
    });
  }
  try {
    cached.conn = await cached.promise;
  } catch (e) {
    cached.promise = null;
    throw httpError(503, 'Could not connect to MongoDB: ' + e.message);
  }
  return cached.conn;
}

export const dbState = () => ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown';

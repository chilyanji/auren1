import mongoose from 'mongoose';
import { env } from './env.js';

/* Reject query fields that aren't in the schema instead of silently
   ignoring them — a typo'd filter key should return an error, not
   every document in the collection. */
mongoose.set('strictQuery', true);

let listenersBound = false;

function bindListeners() {
  if (listenersBound) return;        // nodemon restarts would stack duplicates
  listenersBound = true;

  const c = mongoose.connection;
  c.on('connected',    () => console.log(`[db] connected to "${c.name}"`));
  c.on('disconnected', () => console.warn('[db] disconnected'));
  c.on('reconnected',  () => console.log('[db] reconnected'));
  c.on('error',        (err) => console.error('[db] error:', err.message));
}

export async function connectDB() {
  bindListeners();

  await mongoose.connect(env.mongoUri, {
    // Surface Atlas problems in 10s rather than after the 30s default.
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS: 45_000,

    // Atlas M0 allows 500 concurrent connections across everything that
    // touches the cluster — Compass included. 10 per app instance is ample.
    maxPoolSize: 10,
    minPoolSize: 1,

    /* Mongoose builds every declared index on startup. Convenient in dev,
       dangerous in production: a background build on a large collection can
       stall writes. Build them deliberately there instead. */
    autoIndex: !env.isProd,
  });

  return mongoose.connection;
}

export async function disconnectDB() {
  await mongoose.connection.close(false);
  console.log('[db] connection closed');
}

export const isDbUp = () => mongoose.connection.readyState === 1;
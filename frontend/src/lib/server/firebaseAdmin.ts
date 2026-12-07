import { initializeApp, getApps, cert, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getServerEnv } from './env';

let cachedApp: App | null | undefined;

function getAdminApp(): App | null {
  if (cachedApp !== undefined) return cachedApp;

  const existing = getApps();
  if (existing.length > 0) {
    cachedApp = existing[0];
    return cachedApp;
  }

  const serviceAccountJson = getServerEnv('FIREBASE_SERVICE_ACCOUNT_KEY');
  if (serviceAccountJson) {
    try {
      const parsed = JSON.parse(serviceAccountJson);
      cachedApp = initializeApp({ credential: cert(parsed) });
      return cachedApp;
    } catch (err) {
      console.error('[FirebaseAdmin] Invalid FIREBASE_SERVICE_ACCOUNT_KEY JSON');
      cachedApp = null;
      return null;
    }
  }

  const projectId = getServerEnv('FIREBASE_PROJECT_ID');
  const clientEmail = getServerEnv('FIREBASE_CLIENT_EMAIL');
  const privateKeyRaw = getServerEnv('FIREBASE_PRIVATE_KEY');

  if (projectId && clientEmail && privateKeyRaw) {
    const privateKey = privateKeyRaw.replace(/\\n/g, '\n');
    cachedApp = initializeApp({
      credential: cert({ projectId, clientEmail, privateKey }),
    });
    return cachedApp;
  }

  cachedApp = null;
  return null;
}

export function getAdminFirestore(): Firestore | null {
  const app = getAdminApp();
  return app ? getFirestore(app) : null;
}

export function getAdminAuth(): Auth | null {
  const app = getAdminApp();
  return app ? getAuth(app) : null;
}

/**
 * Verifies a Firebase Bearer ID token from the Authorization header.
 * Returns the authenticated UID or null if unauthenticated / invalid.
 */
export async function verifyFirebaseIdToken(authHeader: string | null): Promise<string | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const auth = getAdminAuth();
  if (!auth) return null;

  try {
    const decoded = await auth.verifyIdToken(token, true);
    return decoded.uid;
  } catch {
    return null;
  }
}

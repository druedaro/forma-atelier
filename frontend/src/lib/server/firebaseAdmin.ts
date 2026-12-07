import { createVerify } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getServerEnv } from './env';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedFirestore: Firestore | null | undefined;
let cachedCerts: { keys: Record<string, string>; expiresAt: number } | null = null;

function getFirebaseProjectId(): string {
  const explicit = getServerEnv('FIREBASE_PROJECT_ID');
  if (explicit) return explicit;

  const saJson = getServerEnv('FIREBASE_SERVICE_ACCOUNT_KEY');
  if (saJson) {
    try {
      const parsed = JSON.parse(saJson);
      if (typeof parsed?.project_id === 'string' && parsed.project_id.trim()) {
        return parsed.project_id.trim();
      }
    } catch {
      // Ignore malformed JSON here; handled in getAdminFirestore
    }
  }

  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const pubId = metaEnv?.PUBLIC_FIREBASE_PROJECT_ID ?? process.env.PUBLIC_FIREBASE_PROJECT_ID ?? '';
  return typeof pubId === 'string' ? pubId.trim() : '';
}

/**
 * Lazily initializes Firebase Admin Firestore only when server credentials are configured.
 * Avoids importing firebase-admin/auth (which pulls in jwks-rsa -> require(esm) on Node < 22.12).
 */
export async function getAdminFirestore(): Promise<Firestore | null> {
  if (cachedFirestore !== undefined) return cachedFirestore;

  const serviceAccountJson = getServerEnv('FIREBASE_SERVICE_ACCOUNT_KEY');
  const projectId = getServerEnv('FIREBASE_PROJECT_ID');
  const clientEmail = getServerEnv('FIREBASE_CLIENT_EMAIL');
  const privateKeyRaw = getServerEnv('FIREBASE_PRIVATE_KEY');

  if (!serviceAccountJson && !(projectId && clientEmail && privateKeyRaw)) {
    cachedFirestore = null;
    return null;
  }

  try {
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getFirestore } = await import('firebase-admin/firestore');

    let app = getApps()[0];
    if (!app) {
      if (serviceAccountJson) {
        const parsed = JSON.parse(serviceAccountJson);
        app = initializeApp({ credential: cert(parsed) });
      } else {
        app = initializeApp({
          credential: cert({
            projectId,
            clientEmail,
            privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
          }),
        });
      }
    }

    cachedFirestore = getFirestore(app);
    return cachedFirestore;
  } catch (err) {
    console.error('[FirebaseAdmin] Failed to initialize Firestore:', (err as Error).message);
    cachedFirestore = null;
    return null;
  }
}

async function fetchFirebasePublicCerts(nowMs = Date.now()): Promise<Record<string, string> | null> {
  if (cachedCerts && cachedCerts.expiresAt > nowMs) {
    return cachedCerts.keys;
  }

  try {
    const res = await fetch(FIREBASE_CERTS_URL);
    if (!res.ok) return null;

    const cacheControl = res.headers.get('cache-control') ?? '';
    const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
    const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
    const keys = (await res.json()) as Record<string, string>;

    if (!keys || typeof keys !== 'object') return null;
    cachedCerts = {
      keys,
      expiresAt: nowMs + Math.max(60, maxAgeSec) * 1000,
    };
    return keys;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/**
 * Verifies a Firebase Bearer ID token cryptographically using Google's RS256 X.509 certificates
 * (pure node:crypto, without jwks-rsa/require-esm issues on Vercel serverless).
 * Returns the authenticated UID or null if unauthenticated / invalid.
 */
export async function verifyFirebaseIdToken(
  authHeader: string | null,
  certOverride?: Record<string, string>
): Promise<string | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const projectId = getFirebaseProjectId();
  if (!projectId) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  const header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(headerB64);
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  const payload = decodeBase64UrlJson<{
    exp?: unknown;
    iat?: unknown;
    auth_time?: unknown;
    aud?: unknown;
    iss?: unknown;
    sub?: unknown;
  }>(payloadB64);
  if (!payload) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) return null;
  if (
    payload.auth_time !== undefined &&
    (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300)
  ) {
    return null;
  }
  if (payload.aud !== projectId) return null;
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    return null;
  }

  const certs = certOverride ?? (await fetchFirebasePublicCerts());
  const certPem = certs?.[header.kid];
  if (!certPem) return null;

  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const valid = verifier.verify(certPem, Buffer.from(sigB64, 'base64url'));
    return valid ? payload.sub : null;
  } catch {
    return null;
  }
}

import type { APIRoute } from 'astro';
import { getAdminFirestore } from '../../lib/server/firebaseAdmin';
import { ContactSchema } from '../../lib/server/schemas';
import { sanitizeText } from '../../lib/security/sanitize';

export const prerender = false;

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

export const POST: APIRoute = async ({ request }) => {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const parsed = ContactSchema.safeParse(rawBody);
  if (!parsed.success) {
    return new Response(
      JSON.stringify({
        error: 'Validation failed',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      }),
      { status: 400, headers: JSON_HEADERS }
    );
  }

  const adminDb = await getAdminFirestore();
  if (!adminDb) {
    console.error('[Contact] Firebase Admin is not configured');
    return new Response(JSON.stringify({ error: 'Contact service unavailable' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }

  try {
    const { FieldValue } = await import('firebase-admin/firestore');
    await adminDb.collection('contacts').add({
      name: sanitizeText(parsed.data.name, 120),
      email: sanitizeText(parsed.data.email, 254),
      subject: sanitizeText(parsed.data.subject, 160),
      message: sanitizeText(parsed.data.message, 3000, true),
      createdAt: FieldValue.serverTimestamp(),
    });

    return new Response(JSON.stringify({ ok: true }), {
      status: 201,
      headers: JSON_HEADERS,
    });
  } catch {
    console.error('[Contact] Failed to save contact message');
    return new Response(JSON.stringify({ error: 'Failed to submit contact message' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }
};

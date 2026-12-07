import type { APIRoute } from 'astro';
import { getStripeClient } from '../../lib/server/env';
import { getAdminFirestore, verifyFirebaseIdToken } from '../../lib/server/firebaseAdmin';
import { CreateOrderSchema, OrderQuerySchema, StripeMetadataSummarySchema } from '../../lib/server/schemas';
import {
  CatalogValidationError,
  STORE_CURRENCY,
  calculateServerOrderTotals,
  decodePaymentIntentItems,
} from '../../lib/server/catalog';
import { signOrderReceiptToken, verifyOrderReceiptToken } from '../../lib/server/receiptToken';
import { sanitizeText } from '../../lib/security/sanitize';

export const prerender = false;

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

export const POST: APIRoute = async ({ request }) => {
  let stripe;
  try {
    stripe = getStripeClient();
  } catch {
    return new Response(JSON.stringify({ error: 'Payment service misconfigured' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }

  if (!stripe) {
    return new Response(JSON.stringify({ error: 'Payment service unavailable' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const parsed = CreateOrderSchema.safeParse(rawBody);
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

  try {
    const uid = await verifyFirebaseIdToken(request.headers.get('authorization'));
    const paymentIntent = await stripe.paymentIntents.retrieve(parsed.data.paymentIntentId);

    if (paymentIntent.status !== 'succeeded' || paymentIntent.currency !== STORE_CURRENCY) {
      return new Response(JSON.stringify({ error: 'Payment not verified' }), {
        status: 402,
        headers: JSON_HEADERS,
      });
    }

    const metaParse = StripeMetadataSummarySchema.safeParse(paymentIntent.metadata ?? {});
    if (!metaParse.success) {
      return new Response(JSON.stringify({ error: 'Invalid PaymentIntent metadata' }), {
        status: 400,
        headers: JSON_HEADERS,
      });
    }

    if (metaParse.data.userId && uid !== metaParse.data.userId) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: JSON_HEADERS,
      });
    }

    const compactItems = decodePaymentIntentItems(paymentIntent.metadata ?? {});
    const totals = await calculateServerOrderTotals(
      compactItems.map((i) => ({ productId: i.id, size: i.s, quantity: i.q })),
      metaParse.data.discountCode
    );

    if (
      totals.totalCents !== paymentIntent.amount ||
      metaParse.data.totalCents !== paymentIntent.amount
    ) {
      return new Response(JSON.stringify({ error: 'Order amount verification mismatch' }), {
        status: 400,
        headers: JSON_HEADERS,
      });
    }

    const now = new Date().toISOString();
    const orderItems = totals.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      productSlug: item.productSlug,
      price: item.unitPriceEur,
      size: item.size,
      quantity: item.quantity,
      image: item.image,
    }));

    const orderDoc = {
      email: sanitizeText(parsed.data.email, 254),
      status: 'paid' as const,
      currency: totals.currency,
      subtotal: totals.subtotalCents / 100,
      discount: totals.discountCents / 100,
      shipping: totals.shippingCents / 100,
      total: totals.totalCents / 100,
      paymentIntentId: paymentIntent.id,
      items: orderItems,
      shipping_name: sanitizeText(parsed.data.shipping_name, 120),
      shipping_address: sanitizeText(parsed.data.shipping_address, 200),
      shipping_city: sanitizeText(parsed.data.shipping_city, 100),
      shipping_zip: sanitizeText(parsed.data.shipping_zip, 10),
      notes: sanitizeText(parsed.data.notes ?? '', 500),
      ...(uid || metaParse.data.userId ? { userId: uid ?? metaParse.data.userId } : {}),
      ...(totals.discountCode ? { discountCode: totals.discountCode } : {}),
      created: now,
      updated: now,
    };

    const adminDb = await getAdminFirestore();
    if (adminDb) {
      await adminDb.collection('orders').doc(paymentIntent.id).set(orderDoc, { merge: true });
    }

    const receiptToken = signOrderReceiptToken(paymentIntent.id);

    return new Response(
      JSON.stringify({
        order: { id: paymentIntent.id, ...orderDoc },
        ...(receiptToken ? { receiptToken } : {}),
      }),
      { status: 201, headers: JSON_HEADERS }
    );
  } catch (err) {
    if (err instanceof CatalogValidationError) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: err.status,
        headers: JSON_HEADERS,
      });
    }

    console.error('[Orders] Error creating order');
    return new Response(JSON.stringify({ error: 'Failed to create order' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }
};

export const GET: APIRoute = async ({ request, url }) => {
  const queryParse = OrderQuerySchema.safeParse({
    id: url.searchParams.get('id') ?? '',
    token: url.searchParams.get('token') ?? undefined,
  });

  if (!queryParse.success) {
    return new Response(JSON.stringify({ error: 'Invalid order query' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const { id, token } = queryParse.data;
  const uid = await verifyFirebaseIdToken(request.headers.get('authorization'));
  const hasValidReceiptToken = verifyOrderReceiptToken(id, token);

  const adminDb = await getAdminFirestore();
  if (!adminDb) {
    return new Response(JSON.stringify({ error: 'Order store unavailable' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }

  try {
    const snap = await adminDb.collection('orders').doc(id).get();
    if (!snap.exists) {
      return new Response(JSON.stringify({ error: 'Order not found' }), {
        status: 404,
        headers: JSON_HEADERS,
      });
    }

    const data = snap.data() as Record<string, unknown>;
    const isOwner = Boolean(uid && typeof data.userId === 'string' && data.userId === uid);

    if (!isOwner && !hasValidReceiptToken) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 403,
        headers: JSON_HEADERS,
      });
    }

    return new Response(JSON.stringify({ order: { id: snap.id, ...data } }), {
      status: 200,
      headers: JSON_HEADERS,
    });
  } catch {
    console.error('[Orders] Error retrieving order');
    return new Response(JSON.stringify({ error: 'Failed to retrieve order' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }
};

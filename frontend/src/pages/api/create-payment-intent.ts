import type { APIRoute } from 'astro';
import { getStripeClient } from '../../lib/server/env';
import { CreatePaymentIntentSchema } from '../../lib/server/schemas';
import {
  CatalogValidationError,
  calculateServerOrderTotals,
  encodePaymentIntentMetadata,
} from '../../lib/server/catalog';
import { verifyFirebaseIdToken } from '../../lib/server/firebaseAdmin';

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
    console.error('[Stripe] Invalid Stripe secret key configuration');
    return new Response(JSON.stringify({ error: 'Payment service misconfigured' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }

  if (!stripe) {
    console.error('[Stripe] STRIPE_SECRET_KEY is not set in environment variables');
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

  const parsed = CreatePaymentIntentSchema.safeParse(rawBody);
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
    const totals = await calculateServerOrderTotals(
      parsed.data.items,
      parsed.data.discountCode
    );
    const metadata = encodePaymentIntentMetadata(totals, uid);

    const paymentIntent = await stripe.paymentIntents.create({
      amount: totals.totalCents,
      currency: totals.currency,
      automatic_payment_methods: { enabled: true },
      metadata,
    });

    return new Response(
      JSON.stringify({
        clientSecret: paymentIntent.client_secret,
        summary: {
          subtotal: totals.subtotalCents / 100,
          discount: totals.discountCents / 100,
          shipping: totals.shippingCents / 100,
          total: totals.totalCents / 100,
          currency: totals.currency,
          discountCode: totals.discountCode ?? null,
        },
      }),
      { status: 200, headers: JSON_HEADERS }
    );
  } catch (err) {
    if (err instanceof CatalogValidationError) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: err.status,
        headers: JSON_HEADERS,
      });
    }

    console.error('[Stripe] Error creating payment intent');
    return new Response(JSON.stringify({ error: 'Payment intent creation failed' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }
};

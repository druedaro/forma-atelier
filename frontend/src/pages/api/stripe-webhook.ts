import type { APIRoute } from 'astro';
import type Stripe from 'stripe';
import { getStripeClient, getStripeWebhookSecret } from '../../lib/server/env';
import { getAdminFirestore } from '../../lib/server/firebaseAdmin';
import {
  STORE_CURRENCY,
  calculateServerOrderTotals,
  decodePaymentIntentItems,
} from '../../lib/server/catalog';
import { StripeMetadataSummarySchema } from '../../lib/server/schemas';

export const prerender = false;

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

export const POST: APIRoute = async ({ request }) => {
  let stripe: Stripe | null;
  let webhookSecret: string;
  try {
    stripe = getStripeClient();
    webhookSecret = getStripeWebhookSecret();
  } catch {
    console.error('[Stripe Webhook] Misconfigured Stripe server secrets');
    return new Response(JSON.stringify({ error: 'Webhook service misconfigured' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }

  if (!stripe || !webhookSecret) {
    console.error('[Stripe Webhook] STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET missing');
    return new Response(JSON.stringify({ error: 'Webhook service unavailable' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }

  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    return new Response(JSON.stringify({ error: 'Missing stripe-signature header' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return new Response(JSON.stringify({ error: 'Unable to read request body' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    console.warn('[Stripe Webhook] Invalid stripe-signature');
    return new Response(JSON.stringify({ error: 'Invalid webhook signature' }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const adminDb = await getAdminFirestore();

  try {
    if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;

      if (paymentIntent.currency !== STORE_CURRENCY || paymentIntent.amount < 50) {
        return new Response(JSON.stringify({ error: 'Invalid payment currency or amount' }), {
          status: 400,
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

      const compactItems = decodePaymentIntentItems(paymentIntent.metadata ?? {});
      const totals = await calculateServerOrderTotals(
        compactItems.map((i) => ({ productId: i.id, size: i.s, quantity: i.q })),
        metaParse.data.discountCode
      );

      if (
        totals.totalCents !== paymentIntent.amount ||
        metaParse.data.totalCents !== paymentIntent.amount
      ) {
        console.error('[Stripe Webhook] Payment amount mismatch with server catalog', {
          paymentIntentId: paymentIntent.id,
          piAmount: paymentIntent.amount,
          serverTotal: totals.totalCents,
        });
        return new Response(JSON.stringify({ error: 'Amount verification mismatch' }), {
          status: 400,
          headers: JSON_HEADERS,
        });
      }

      if (adminDb) {
        const now = new Date().toISOString();
        const orderRef = adminDb.collection('orders').doc(paymentIntent.id);
        await orderRef.set(
          {
            paymentIntentId: paymentIntent.id,
            status: 'paid',
            currency: totals.currency,
            subtotal: totals.subtotalCents / 100,
            discount: totals.discountCents / 100,
            shipping: totals.shippingCents / 100,
            total: totals.totalCents / 100,
            amountReceivedCents: paymentIntent.amount_received,
            items: totals.items.map((item) => ({
              productId: item.productId,
              productName: item.productName,
              productSlug: item.productSlug,
              price: item.unitPriceEur,
              size: item.size,
              quantity: item.quantity,
              image: item.image,
            })),
            ...(metaParse.data.userId ? { userId: metaParse.data.userId } : {}),
            ...(totals.discountCode ? { discountCode: totals.discountCode } : {}),
            paidAt: now,
            updated: now,
          },
          { merge: true }
        );
      }
    } else if (event.type === 'payment_intent.payment_failed') {
      const paymentIntent = event.data.object as Stripe.PaymentIntent;
      if (adminDb && paymentIntent?.id) {
        const orderRef = adminDb.collection('orders').doc(paymentIntent.id);
        const existing = await orderRef.get();
        if (existing.exists) {
          await orderRef.update({
            status: 'cancelled',
            updated: new Date().toISOString(),
          });
        }
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: JSON_HEADERS,
    });
  } catch {
    console.error('[Stripe Webhook] Failed to process webhook event');
    return new Response(JSON.stringify({ error: 'Webhook processing failed' }), {
      status: 500,
      headers: JSON_HEADERS,
    });
  }
};

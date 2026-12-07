import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync, createSign } from 'node:crypto';
import Stripe from 'stripe';
import fs from 'node:fs';
import path from 'node:path';
import {
  calculateServerOrderTotals,
  encodePaymentIntentMetadata,
  CatalogValidationError,
} from '../catalog';
import { CreatePaymentIntentSchema, ContactSchema } from '../schemas';
import { signOrderReceiptToken, verifyOrderReceiptToken } from '../receiptToken';
import { verifyFirebaseIdToken } from '../firebaseAdmin';

const mockPaymentIntentsCreate = vi.fn();
const mockPaymentIntentsRetrieve = vi.fn();

vi.mock('stripe', async () => {
  const actual = await vi.importActual<typeof import('stripe')>('stripe');
  class MockStripe {
    static webhooks = actual.default.webhooks;
    webhooks = actual.default.webhooks;
    paymentIntents = {
      create: mockPaymentIntentsCreate,
      retrieve: mockPaymentIntentsRetrieve,
    };
  }
  return {
    ...actual,
    default: MockStripe,
  };
});

describe('Server-side catalog pricing & Zod validation', () => {
  it('computes authoritative prices, shipping, and currency on server', async () => {
    const totals = await calculateServerOrderTotals([
      { productId: 'prod_1', size: 'M', quantity: 1 },
    ]);
    expect(totals.currency).toBe('eur');
    expect(totals.subtotalCents).toBe(185000);
    expect(totals.shippingCents).toBe(0); // > 200 EUR
    expect(totals.discountCents).toBe(0);
    expect(totals.totalCents).toBe(185000);
  });

  it('applies server-side promotional discount and shipping threshold', async () => {
    // prod_1_5 is 320 EUR -> 10% off = 288 EUR (still > 200 EUR, free shipping)
    const totals = await calculateServerOrderTotals(
      [{ productId: 'prod_1_5', size: 'S', quantity: 1 }],
      'atelier10'
    );
    expect(totals.subtotalCents).toBe(32000);
    expect(totals.discountCents).toBe(3200);
    expect(totals.shippingCents).toBe(0);
    expect(totals.totalCents).toBe(28800);
    expect(totals.discountCode).toBe('ATELIER10');
  });

  it('rejects unknown discount codes, unknown products, and invalid sizes', async () => {
    await expect(
      calculateServerOrderTotals([{ productId: 'prod_1', size: 'M', quantity: 1 }], 'FREE100')
    ).rejects.toThrow(CatalogValidationError);

    await expect(
      calculateServerOrderTotals([{ productId: 'nonexistent', size: 'M', quantity: 1 }])
    ).rejects.toThrow(CatalogValidationError);

    await expect(
      calculateServerOrderTotals([{ productId: 'prod_1', size: 'XXXL', quantity: 1 }])
    ).rejects.toThrow(CatalogValidationError);
  });

  it('CreatePaymentIntentSchema rejects client-injected amount/price/currency fields', () => {
    const tampered = CreatePaymentIntentSchema.safeParse({
      items: [{ productId: 'prod_1', size: 'M', quantity: 1 }],
      amount: 50,
      currency: 'usd',
    });
    expect(tampered.success).toBe(false);
  });

  it('ContactSchema validates inputs strictly', () => {
    expect(
      ContactSchema.safeParse({
        name: 'Ana',
        email: 'ana@example.com',
        subject: 'Cita',
        message: 'Quisiera reservar una cita privada.',
      }).success
    ).toBe(true);

    expect(
      ContactSchema.safeParse({
        name: 'Ana',
        email: 'not-an-email',
        subject: 'Cita',
        message: 'Hola',
      }).success
    ).toBe(false);
  });
});

describe('SSR API endpoints: create-payment-intent, stripe-webhook, orders', () => {
  const originalEnv = { ...process.env };
  const testWebhookSecret = 'whsec_test_secret_forma_atelier_123456';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_SECRET_KEY = 'sk_test_mock_forma_atelier';
    process.env.STRIPE_WEBHOOK_SECRET = testWebhookSecret;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('POST /api/create-payment-intent ignores client amounts and uses catalog totals', async () => {
    const { POST } = await import('../../../pages/api/create-payment-intent');
    mockPaymentIntentsCreate.mockResolvedValueOnce({
      id: 'pi_test_1234567890',
      client_secret: 'pi_test_secret_123',
    });

    // Tampered request attempting to pass amount: 50
    const badReq = new Request('http://localhost/api/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ productId: 'prod_1', size: 'M', quantity: 1 }],
        amount: 50,
      }),
    });
    const badRes = await POST({ request: badReq } as any);
    expect(badRes.status).toBe(400);
    expect(mockPaymentIntentsCreate).not.toHaveBeenCalled();

    // Valid request computes server-side price (1850 EUR = 185000 cents)
    const goodReq = new Request('http://localhost/api/create-payment-intent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ productId: 'prod_1', size: 'M', quantity: 1 }],
      }),
    });
    const goodRes = await POST({ request: goodReq } as any);
    expect(goodRes.status).toBe(200);
    expect(mockPaymentIntentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 185000,
        currency: 'eur',
      })
    );
    const body = await goodRes.json();
    expect(body.clientSecret).toBe('pi_test_secret_123');
    expect(body.summary.total).toBe(1850);
  });

  it('POST /api/stripe-webhook verifies stripe-signature cryptographically', async () => {
    const { POST } = await import('../../../pages/api/stripe-webhook');

    // Missing header -> 400
    const missingSigReq = new Request('http://localhost/api/stripe-webhook', {
      method: 'POST',
      body: '{}',
    });
    const missingSigRes = await POST({ request: missingSigReq } as any);
    expect(missingSigRes.status).toBe(400);

    // Invalid signature -> 400
    const invalidSigReq = new Request('http://localhost/api/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 't=12345,v1=invalidhmac' },
      body: '{"id":"evt_1","type":"payment_intent.succeeded"}',
    });
    const invalidSigRes = await POST({ request: invalidSigReq } as any);
    expect(invalidSigRes.status).toBe(400);

    // Valid cryptographic Stripe signature with server-verified metadata -> 200
    const totals = await calculateServerOrderTotals([
      { productId: 'prod_1', size: 'M', quantity: 1 },
    ]);
    const metadata = encodePaymentIntentMetadata(totals);
    const eventPayload = JSON.stringify({
      id: 'evt_test_valid',
      object: 'event',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_3QValidSignature123',
          object: 'payment_intent',
          amount: 185000,
          amount_received: 185000,
          currency: 'eur',
          status: 'succeeded',
          metadata,
        },
      },
    });

    const validHeader = Stripe.webhooks.generateTestHeaderString({
      payload: eventPayload,
      secret: testWebhookSecret,
    });

    const validReq = new Request('http://localhost/api/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': validHeader },
      body: eventPayload,
    });
    const validRes = await POST({ request: validReq } as any);
    expect(validRes.status).toBe(200);
  });

  it('POST /api/stripe-webhook rejects tampered amount even with valid signature', async () => {
    const { POST } = await import('../../../pages/api/stripe-webhook');
    const totals = await calculateServerOrderTotals([
      { productId: 'prod_1', size: 'M', quantity: 1 },
    ]);
    const metadata = encodePaymentIntentMetadata(totals);
    const tamperedEvent = JSON.stringify({
      id: 'evt_test_tampered',
      object: 'event',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_3QTampered123456',
          object: 'payment_intent',
          amount: 100, // mismatched!
          amount_received: 100,
          currency: 'eur',
          status: 'succeeded',
          metadata,
        },
      },
    });

    const header = Stripe.webhooks.generateTestHeaderString({
      payload: tamperedEvent,
      secret: testWebhookSecret,
    });

    const res = await POST({
      request: new Request('http://localhost/api/stripe-webhook', {
        method: 'POST',
        headers: { 'stripe-signature': header },
        body: tamperedEvent,
      }),
    } as any);
    expect(res.status).toBe(400);
  });

  it('signs and verifies order receipt tokens in constant time', () => {
    const token = signOrderReceiptToken('pi_3QTestOrder123', 1_000_000);
    expect(token).not.toBeNull();
    expect(verifyOrderReceiptToken('pi_3QTestOrder123', token, 1_000_500)).toBe(true);
    expect(verifyOrderReceiptToken('pi_3QOtherOrder999', token, 1_000_500)).toBe(false);
    expect(verifyOrderReceiptToken('pi_3QTestOrder123', token, 1_000_000 + 1000 * 60 * 60 * 25)).toBe(false);
  });

  it('verifies Firebase RS256 ID tokens cryptographically and rejects tampered/expired tokens', async () => {
    process.env.FIREBASE_PROJECT_ID = 'forma-test-proj';
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const signJwt = (header: object, payload: object) => {
      const h = Buffer.from(JSON.stringify(header)).toString('base64url');
      const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url');
      return `${h}.${p}.${s}`;
    };

    const now = Math.floor(Date.now() / 1000);
    const validToken = signJwt(
      { alg: 'RS256', kid: 'kid_1' },
      {
        aud: 'forma-test-proj',
        iss: 'https://securetoken.google.com/forma-test-proj',
        sub: 'user_abc_123',
        iat: now - 10,
        exp: now + 3600,
      }
    );

    expect(await verifyFirebaseIdToken(`Bearer ${validToken}`, { kid_1: pubPem })).toBe('user_abc_123');

    const expiredToken = signJwt(
      { alg: 'RS256', kid: 'kid_1' },
      {
        aud: 'forma-test-proj',
        iss: 'https://securetoken.google.com/forma-test-proj',
        sub: 'user_abc_123',
        iat: now - 7200,
        exp: now - 10,
      }
    );
    expect(await verifyFirebaseIdToken(`Bearer ${expiredToken}`, { kid_1: pubPem })).toBeNull();

    const wrongAlgToken = signJwt(
      { alg: 'none', kid: 'kid_1' },
      {
        aud: 'forma-test-proj',
        iss: 'https://securetoken.google.com/forma-test-proj',
        sub: 'user_abc_123',
        iat: now - 10,
        exp: now + 3600,
      }
    );
    expect(await verifyFirebaseIdToken(`Bearer ${wrongAlgToken}`, { kid_1: pubPem })).toBeNull();
  });
});

describe('Deployment configuration, Firestore rules & secret hygiene', () => {
  const rootDir = path.resolve(__dirname, '../../../..');

  it('vercel.json configures strict CSP without unsafe-eval and required security headers', () => {
    const vercelJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8'));
    const catchAll = vercelJson.headers.find((h: any) => h.source === '/(.*)');
    expect(catchAll).toBeDefined();

    const headerMap = Object.fromEntries(
      catchAll.headers.map((h: { key: string; value: string }) => [h.key, h.value])
    );

    expect(headerMap['X-Frame-Options']).toBe('DENY');
    expect(headerMap['X-Content-Type-Options']).toBe('nosniff');
    expect(headerMap['Strict-Transport-Security']).toContain('max-age=');

    const csp = headerMap['Content-Security-Policy'];
    expect(csp).toBeDefined();
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://js.stripe.com');
    expect(csp).toContain('https://api.stripe.com');
    expect(csp).toContain('https://firestore.googleapis.com');
    expect(csp).toContain('https://identitytoolkit.googleapis.com');
  });

  it('firestore.rules enforces strict auth UID isolation and denies client order/contact writes', () => {
    const rules = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
    expect(rules).toContain('request.auth != null');
    expect(rules).toContain('request.auth.uid == userId');
    expect(rules).toContain('isOwner(userId)');
    expect(rules).toContain('resource.data.userId == request.auth.uid');
    expect(rules).toContain('allow create, update, delete: if false;');
    expect(rules).not.toMatch(/match \/orders\/\{orderId\}[\s\S]*?allow create:\s*if\s*true/);
    expect(rules).not.toMatch(/match \/contacts\/\{contactId\}[\s\S]*?allow create:\s*if\s*true/);
  });

  it('never exposes secret keys with PUBLIC_ prefix in src/', () => {
    const srcDir = path.join(rootDir, 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|astro|js|mjs)$/.test(entry.name)) files.push(full);
      }
    };
    walk(srcDir);

    const forbiddenPattern = /PUBLIC_(STRIPE_SECRET|STRIPE_WEBHOOK|FIREBASE_PRIVATE|FIREBASE_SERVICE_ACCOUNT|FIREBASE_CLIENT_EMAIL|ORDER_RECEIPT)/;
    for (const file of files) {
      if (file.endsWith('securityCheckout.test.ts')) continue;
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toMatch(forbiddenPattern);
    }
  });
});

import Stripe from 'stripe';

/**
 * Reads a server-only environment variable. Never reads PUBLIC_* variables.
 */
export function getServerEnv(name: string): string {
  if (name.startsWith('PUBLIC_')) {
    throw new Error(`Refusing to load public env var "${name}" as server secret`);
  }
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const val = metaEnv?.[name] ?? process.env[name] ?? '';
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * Creates a server-only Stripe client after verifying the secret key format.
 */
export function getStripeClient(): Stripe | null {
  const secretKey = getServerEnv('STRIPE_SECRET_KEY');
  if (!secretKey) return null;
  if (secretKey.startsWith('pk_')) {
    throw new Error('STRIPE_SECRET_KEY must not be a publishable key');
  }
  return new Stripe(secretKey);
}

export function getStripeWebhookSecret(): string {
  const secret = getServerEnv('STRIPE_WEBHOOK_SECRET');
  if (secret && secret.startsWith('pk_')) {
    throw new Error('STRIPE_WEBHOOK_SECRET must not be a publishable key');
  }
  return secret;
}

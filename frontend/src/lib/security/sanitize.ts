/**
 * Client- and server-safe sanitization helpers for URLs, slugs, text, and JSON-LD.
 */

const SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_ORDER_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_PAYMENT_INTENT_RE = /^pi_[a-zA-Z0-9_]{8,128}$/;

/**
 * Strips ASCII control characters from untrusted text while optionally preserving newlines.
 */
export function sanitizeText(value: unknown, maxLength = 2000, preserveNewlines = false): string {
  if (typeof value !== 'string') return '';
  const pattern = preserveNewlines
    ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
    : /[\u0000-\u001F\u007F]/g;
  return value.replace(pattern, '').trim().slice(0, maxLength);
}

/**
 * Validates that an image URL is a safe relative path (e.g. /assets/... or img.jpg) or HTTPS URL.
 * Rejects javascript:, data:, vbscript:, http:, protocol-relative //, and malformed URLs.
 */
export function sanitizeImageUrl(url: unknown): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return '';

  // Reject protocol-relative // and dangerous characters
  if (trimmed.startsWith('//') || /[<>"'`\\]/.test(trimmed)) return '';

  // If it has a URL scheme, allow ONLY https:
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.includes(':')) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'https:' ? parsed.toString() : '';
    } catch {
      return '';
    }
  }

  // Relative path without scheme (e.g. /assets/photo.avif or img1.jpg)
  return trimmed;
}

/**
 * Validates and returns a safe product/collection slug segment for /products/[slug].
 */
export function sanitizeSlug(slug: unknown): string {
  if (typeof slug !== 'string') return '';
  const trimmed = slug.trim();
  return SAFE_SLUG_RE.test(trimmed) ? trimmed : '';
}

export function isValidOrderId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_ORDER_ID_RE.test(id.trim());
}

export function isValidPaymentIntentId(id: unknown): id is string {
  return typeof id === 'string' && SAFE_PAYMENT_INTENT_RE.test(id.trim());
}

/**
 * Safely serializes or re-serializes JSON-LD payloads for <script type="application/ld+json">
 * by escaping HTML/script breakout characters (<, >, &, U+2028, U+2029).
 */
export function sanitizeJsonLd(input: unknown): string | null {
  if (input === null || input === undefined) return null;

  let parsed: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  return JSON.stringify(parsed)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

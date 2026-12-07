import { describe, it, expect } from 'vitest';
import {
  sanitizeImageUrl,
  sanitizeSlug,
  sanitizeJsonLd,
  sanitizeText,
  isValidOrderId,
  isValidPaymentIntentId,
} from '../sanitize';

describe('sanitize helpers (XSS & injection prevention)', () => {
  it('sanitizeImageUrl allows local /assets paths and https URLs', () => {
    expect(sanitizeImageUrl('/assets/vestido.avif')).toBe('/assets/vestido.avif');
    expect(sanitizeImageUrl('https://cdn.example.com/img.avif')).toBe('https://cdn.example.com/img.avif');
  });

  it('sanitizeImageUrl blocks javascript:, data:, http:, and protocol-relative URLs', () => {
    expect(sanitizeImageUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeImageUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeImageUrl('http://insecure.example.com/a.jpg')).toBe('');
    expect(sanitizeImageUrl('//evil.com/x.png')).toBe('');
    expect(sanitizeImageUrl('vbscript:msgbox(1)')).toBe('');
  });

  it('sanitizeSlug allows valid slugs and blocks path traversal / XSS', () => {
    expect(sanitizeSlug('vestido-silk-georgette')).toBe('vestido-silk-georgette');
    expect(sanitizeSlug('prod_1')).toBe('prod_1');
    expect(sanitizeSlug('../admin')).toBe('');
    expect(sanitizeSlug('foo/bar')).toBe('');
    expect(sanitizeSlug('javascript:alert(1)')).toBe('');
    expect(sanitizeSlug('<script>alert(1)</script>')).toBe('');
  });

  it('sanitizeJsonLd escapes script-breakout sequences and rejects invalid JSON', () => {
    const malicious = JSON.stringify({
      name: '</script><script>alert("xss")</script>',
      description: 'A & B > C < D',
    });
    const escaped = sanitizeJsonLd(malicious);
    expect(escaped).not.toBeNull();
    expect(escaped).not.toContain('</script>');
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('\\u003c/script\\u003e');
    expect(escaped).toContain('\\u0026');
    expect(JSON.parse(escaped!)).toEqual({
      name: '</script><script>alert("xss")</script>',
      description: 'A & B > C < D',
    });

    expect(sanitizeJsonLd('not valid json <script>')).toBeNull();
  });

  it('sanitizeText strips control characters and enforces maxLength', () => {
    expect(sanitizeText('  Hola\u0000Mundo\u0007  ', 20)).toBe('HolaMundo');
    expect(sanitizeText('abcdef', 3)).toBe('abc');
  });

  it('validates orderId and paymentIntentId formats', () => {
    expect(isValidOrderId('pi_3Qabc123XYZ')).toBe(true);
    expect(isValidOrderId('../etc/passwd')).toBe(false);
    expect(isValidPaymentIntentId('pi_3Qabc123XYZ987')).toBe(true);
    expect(isValidPaymentIntentId('ord_123')).toBe(false);
  });
});

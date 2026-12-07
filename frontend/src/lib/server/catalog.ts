import type { Product } from '../types';
import { mockProducts } from '../mock/data';
import { getAdminFirestore } from './firebaseAdmin';
import { MetadataCompactItemSchema, type CheckoutItemSchema } from './schemas';
import { sanitizeImageUrl, sanitizeSlug, sanitizeText } from '../security/sanitize';
import { z } from 'zod';

export const STORE_CURRENCY = 'eur' as const;
export const FREE_SHIPPING_THRESHOLD_CENTS = 20000; // 200.00 EUR
export const STANDARD_SHIPPING_CENTS = 1500; // 15.00 EUR
export const MIN_STRIPE_AMOUNT_CENTS = 50; // 0.50 EUR

/**
 * Server-authoritative promotional discount rules.
 * Client-submitted percentages or discount amounts are never accepted.
 */
const SERVER_DISCOUNTS: Readonly<Record<string, { percent: number }>> = {
  ATELIER10: { percent: 10 },
  BIENVENIDA15: { percent: 15 },
};

export class CatalogValidationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CatalogValidationError';
    this.status = status;
  }
}

function normalizeProduct(id: string, raw: Record<string, unknown>): Product {
  const images = Array.isArray(raw.images)
    ? raw.images.map(sanitizeImageUrl).filter(Boolean)
    : [];

  return {
    id,
    name: sanitizeText(raw.name, 200),
    slug: sanitizeSlug(raw.slug) || sanitizeSlug(id),
    description: sanitizeText(raw.description, 2000),
    price: typeof raw.price === 'number' && Number.isFinite(raw.price) ? raw.price : 0,
    collection: sanitizeText(raw.collection, 100),
    category: sanitizeText(raw.category, 100),
    images,
    sizes: Array.isArray(raw.sizes) ? raw.sizes.map(s => sanitizeText(s, 32)).filter(Boolean) : [],
    available: typeof raw.available === 'boolean' ? raw.available : true,
    featured: typeof raw.featured === 'boolean' ? raw.featured : false,
    composition: sanitizeText(raw.composition, 500),
    care: Array.isArray(raw.care) ? raw.care.map(c => sanitizeText(c, 200)).filter(Boolean) : [],
    material: typeof raw.material === 'string' ? sanitizeText(raw.material, 200) : undefined,
    origin: typeof raw.origin === 'string' ? sanitizeText(raw.origin, 200) : undefined,
  };
}

function findMockProduct(idOrSlug: string): Product | null {
  const found = (mockProducts as unknown as Product[]).find(
    (p) => p.id === idOrSlug || p.slug === idOrSlug
  );
  return found ?? null;
}

/**
 * Looks up a product from the authoritative catalog (Firestore Admin first, falling back
 * to bundled catalog only when Firestore is unconfigured or empty).
 */
export async function getCatalogProduct(idOrSlug: string): Promise<Product | null> {
  const adminDb = await getAdminFirestore();
  if (adminDb) {
    try {
      const byId = await adminDb.collection('products').doc(idOrSlug).get();
      if (byId.exists) {
        const product = normalizeProduct(byId.id, byId.data() as Record<string, unknown>);
        if (product.images.length === 0) {
          const mock = findMockProduct(product.slug);
          if (mock) product.images = mock.images;
        }
        return product;
      }

      const bySlug = await adminDb
        .collection('products')
        .where('slug', '==', idOrSlug)
        .limit(1)
        .get();
      if (!bySlug.empty) {
        const docSnap = bySlug.docs[0];
        const product = normalizeProduct(docSnap.id, docSnap.data() as Record<string, unknown>);
        if (product.images.length === 0) {
          const mock = findMockProduct(product.slug);
          if (mock) product.images = mock.images;
        }
        return product;
      }

      // Check if Firestore products collection is empty (not seeded yet)
      const anyDoc = await adminDb.collection('products').limit(1).get();
      if (!anyDoc.empty) {
        // Catalog is seeded in Firestore and this product doesn't exist
        return null;
      }
    } catch (err) {
      console.warn('[Catalog] Firestore lookup failed, checking fallback catalog:', (err as Error).message);
    }
  }

  return findMockProduct(idOrSlug);
}

export interface VerifiedLineItem {
  productId: string;
  productName: string;
  productSlug: string;
  image: string;
  size: string;
  quantity: number;
  unitPriceCents: number;
  unitPriceEur: number;
  lineTotalCents: number;
}

export interface ServerOrderTotals {
  items: VerifiedLineItem[];
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  currency: typeof STORE_CURRENCY;
  discountCode?: string;
}

type RawItem = z.infer<typeof CheckoutItemSchema>;

/**
 * Computes authoritative prices, discounts, shipping, and total purely on the server.
 */
export async function calculateServerOrderTotals(
  rawItems: RawItem[],
  rawDiscountCode?: string
): Promise<ServerOrderTotals> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new CatalogValidationError('La cesta no puede estar vacía', 400);
  }

  // Merge duplicate (productId, size) lines while enforcing per-line quantity cap
  const mergedMap = new Map<string, RawItem>();
  for (const item of rawItems) {
    const key = `${item.productId}::${item.size}`;
    const existing = mergedMap.get(key);
    if (existing) {
      const combinedQty = existing.quantity + item.quantity;
      if (combinedQty > 20) {
        throw new CatalogValidationError('Máximo 20 unidades por prenda', 400);
      }
      existing.quantity = combinedQty;
    } else {
      mergedMap.set(key, { ...item });
    }
  }

  const verifiedItems: VerifiedLineItem[] = [];
  let subtotalCents = 0;

  for (const item of mergedMap.values()) {
    const product = await getCatalogProduct(item.productId);
    if (!product) {
      throw new CatalogValidationError(`Producto no encontrado: ${item.productId}`, 400);
    }
    if (!product.available) {
      throw new CatalogValidationError(`Producto agotado: ${product.name}`, 400);
    }
    if (product.sizes.length > 0 && !product.sizes.includes(item.size)) {
      throw new CatalogValidationError(`Talla no disponible para ${product.name}`, 400);
    }
    if (!Number.isFinite(product.price) || product.price <= 0) {
      throw new CatalogValidationError(`Precio inválido en catálogo para ${product.name}`, 500);
    }

    const unitPriceCents = Math.round(product.price * 100);
    const lineTotalCents = unitPriceCents * item.quantity;
    subtotalCents += lineTotalCents;

    verifiedItems.push({
      productId: product.id,
      productName: product.name,
      productSlug: product.slug,
      image: product.images[0] ?? '',
      size: item.size,
      quantity: item.quantity,
      unitPriceCents,
      unitPriceEur: unitPriceCents / 100,
      lineTotalCents,
    });
  }

  let discountCents = 0;
  let normalizedDiscountCode: string | undefined;
  if (rawDiscountCode) {
    const code = rawDiscountCode.trim().toUpperCase();
    const rule = SERVER_DISCOUNTS[code];
    if (!rule) {
      throw new CatalogValidationError('Código de descuento no válido', 400);
    }
    normalizedDiscountCode = code;
    discountCents = Math.round((subtotalCents * rule.percent) / 100);
  }

  const discountedSubtotalCents = Math.max(0, subtotalCents - discountCents);
  const shippingCents =
    discountedSubtotalCents > 0 && discountedSubtotalCents <= FREE_SHIPPING_THRESHOLD_CENTS
      ? STANDARD_SHIPPING_CENTS
      : 0;
  const totalCents = discountedSubtotalCents + shippingCents;

  if (totalCents < MIN_STRIPE_AMOUNT_CENTS) {
    throw new CatalogValidationError('El importe mínimo del pedido es 0,50 €', 400);
  }

  return {
    items: verifiedItems,
    subtotalCents,
    discountCents,
    shippingCents,
    totalCents,
    currency: STORE_CURRENCY,
    discountCode: normalizedDiscountCode,
  };
}

/**
 * Encodes server-verified order summary into Stripe PaymentIntent metadata
 * respecting Stripe's 500-character-per-value limit.
 */
export function encodePaymentIntentMetadata(
  totals: ServerOrderTotals,
  userId?: string | null
): Record<string, string> {
  const compactItems = totals.items.map((item) => ({
    id: item.productId,
    s: item.size,
    q: item.quantity,
    u: item.unitPriceCents,
  }));
  const serialized = JSON.stringify(compactItems);
  const chunkSize = 450;
  const chunks: Record<string, string> = {};
  const chunkCount = Math.ceil(serialized.length / chunkSize);

  for (let i = 0; i < chunkCount; i++) {
    chunks[`items_${i}`] = serialized.slice(i * chunkSize, (i + 1) * chunkSize);
  }

  return {
    ...chunks,
    itemsChunks: String(chunkCount),
    currency: totals.currency,
    subtotalCents: String(totals.subtotalCents),
    discountCents: String(totals.discountCents),
    shippingCents: String(totals.shippingCents),
    totalCents: String(totals.totalCents),
    ...(totals.discountCode ? { discountCode: totals.discountCode } : {}),
    ...(userId ? { userId } : {}),
  };
}

/**
 * Decodes and validates compact line items stored in Stripe PaymentIntent metadata.
 */
export function decodePaymentIntentItems(metadata: Record<string, string | undefined>) {
  const chunkCount = Number(metadata.itemsChunks ?? '0');
  if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 20) {
    throw new CatalogValidationError('Metadatos de artículos inválidos en PaymentIntent', 400);
  }

  let joined = '';
  for (let i = 0; i < chunkCount; i++) {
    const part = metadata[`items_${i}`];
    if (typeof part !== 'string') {
      throw new CatalogValidationError('Metadatos de artículos incompletos en PaymentIntent', 400);
    }
    joined += part;
  }

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(joined);
  } catch {
    throw new CatalogValidationError('JSON de metadatos inválido en PaymentIntent', 400);
  }

  const parsed = z.array(MetadataCompactItemSchema).min(1).max(50).safeParse(rawParsed);
  if (!parsed.success) {
    throw new CatalogValidationError('Estructura de artículos inválida en PaymentIntent', 400);
  }

  return parsed.data;
}

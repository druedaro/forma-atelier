import { collection, getDocs, query, where, doc, getDoc, type DocumentData } from 'firebase/firestore';
import { db } from '../firebase';
import type { Product } from '../types';
import { mockProducts } from '../mock/data';
import { sanitizeImageUrl, sanitizeSlug, sanitizeText } from '../security/sanitize';

function docToProduct(id: string, data: DocumentData): Product {
  const safeImages = Array.isArray(data.images)
    ? data.images.map(sanitizeImageUrl).filter(Boolean)
    : [];

  return {
    id: sanitizeSlug(id) || id,
    name: sanitizeText(data.name, 200),
    slug: sanitizeSlug(data.slug) || sanitizeSlug(id),
    description: sanitizeText(data.description, 2000),
    price: typeof data.price === 'number' && Number.isFinite(data.price) && data.price >= 0 ? data.price : 0,
    collection: sanitizeText(data.collection, 100),
    category: sanitizeText(data.category, 100),
    images: safeImages,
    sizes: Array.isArray(data.sizes) ? data.sizes.map((s: unknown) => sanitizeText(s, 32)).filter(Boolean) : [],
    available: typeof data.available === 'boolean' ? data.available : true,
    featured: typeof data.featured === 'boolean' ? data.featured : false,
    composition: sanitizeText(data.composition, 500),
    care: Array.isArray(data.care) ? data.care.map((c: unknown) => sanitizeText(c, 200)).filter(Boolean) : [],
    material: typeof data.material === 'string' ? sanitizeText(data.material, 200) : undefined,
    origin: typeof data.origin === 'string' ? sanitizeText(data.origin, 200) : undefined,
  };
}

function withMockImages(product: Product): Product {
  if (!product.images || product.images.length === 0) {
    const mock = (mockProducts as unknown as Product[]).find(p => p.slug === product.slug);
    if (mock) product.images = mock.images;
  }
  return product;
}

export async function getProducts(): Promise<Product[]> {
  try {
    const snap = await getDocs(collection(db, 'products'));
    if (snap.empty) return mockProducts as unknown as Product[];
    return snap.docs
      .map(d => withMockImages(docToProduct(d.id, d.data())))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    console.warn('[API] Firestore unavailable, using mock data:', err);
    return mockProducts as unknown as Product[];
  }
}

export async function getProductsByCollection(collectionSlug: string): Promise<Product[]> {
  try {
    const q = query(collection(db, 'products'), where('collection', '==', collectionSlug));
    const snap = await getDocs(q);
    if (snap.empty) return (mockProducts as unknown as Product[]).filter(p => p.collection === collectionSlug);
    return snap.docs
      .map(d => withMockImages(docToProduct(d.id, d.data())))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    console.warn('[API] Firestore unavailable, using mock data:', err);
    return (mockProducts as unknown as Product[]).filter(p => p.collection === collectionSlug);
  }
}

export async function getProductBySlug(slug: string): Promise<Product | null> {
  const safeSlug = sanitizeSlug(slug);
  if (!safeSlug) return null;
  try {
    const q = query(collection(db, 'products'), where('slug', '==', safeSlug));
    const snap = await getDocs(q);
    if (snap.empty) return (mockProducts as unknown as Product[]).find(p => p.slug === safeSlug) ?? null;
    const d = snap.docs[0];
    return withMockImages(docToProduct(d.id, d.data()));
  } catch (err) {
    console.warn('[API] Firestore unavailable, using mock data:', err);
    return (mockProducts as unknown as Product[]).find(p => p.slug === safeSlug) ?? null;
  }
}

export async function getFeaturedProducts(): Promise<Product[]> {
  try {
    const q = query(collection(db, 'products'), where('featured', '==', true));
    const snap = await getDocs(q);
    if (snap.empty) return (mockProducts as unknown as Product[]).filter(p => p.featured);
    return snap.docs
      .map(d => withMockImages(docToProduct(d.id, d.data())))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    console.warn('[API] Firestore unavailable, using mock data:', err);
    return (mockProducts as unknown as Product[]).filter(p => p.featured);
  }
}

export async function getProductById(id: string): Promise<Product | null> {
  const safeId = sanitizeSlug(id);
  if (!safeId) return null;
  try {
    const snap = await getDoc(doc(db, 'products', safeId));
    if (!snap.exists()) return null;
    return withMockImages(docToProduct(snap.id, snap.data()));
  } catch {
    return null;
  }
}

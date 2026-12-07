import { auth } from '../firebase';
import { isValidOrderId, isValidPaymentIntentId } from '../security/sanitize';
import type { Order } from '../types';

export interface CreateOrderInput {
  email: string;
  shipping_name: string;
  shipping_address: string;
  shipping_city: string;
  shipping_zip: string;
  paymentIntentId: string;
  notes?: string;
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  try {
    const token = await auth?.currentUser?.getIdToken?.();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // Guest / unauthenticated checkout proceeds without Bearer token
  }
  return headers;
}

export async function createOrder(input: CreateOrderInput): Promise<Order> {
  if (!isValidPaymentIntentId(input.paymentIntentId)) {
    throw new Error('Identificador de pago inválido');
  }

  const authHeaders = await getAuthHeaders();
  const response = await fetch('/api/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify({
      paymentIntentId: input.paymentIntentId,
      email: input.email,
      shipping_name: input.shipping_name,
      shipping_address: input.shipping_address,
      shipping_city: input.shipping_city,
      shipping_zip: input.shipping_zip,
      ...(input.notes ? { notes: input.notes } : {}),
    }),
  });

  if (!response.ok) {
    throw new Error('No se pudo registrar el pedido');
  }

  const data = await response.json();
  if (typeof window !== 'undefined' && typeof data.receiptToken === 'string') {
    try {
      sessionStorage.setItem('forma_order_token', data.receiptToken);
    } catch {
      // Ignore storage quota errors
    }
  }

  return data.order as Order;
}

export async function getOrder(id: string): Promise<Order | null> {
  if (!isValidOrderId(id)) return null;

  try {
    const authHeaders = await getAuthHeaders();
    let receiptToken: string | null = null;
    if (typeof window !== 'undefined') {
      try {
        receiptToken = sessionStorage.getItem('forma_order_token');
      } catch {
        receiptToken = null;
      }
    }

    const params = new URLSearchParams({ id });
    if (receiptToken) {
      params.set('token', receiptToken);
    }

    const response = await fetch(`/api/orders?${params.toString()}`, {
      headers: authHeaders,
    });
    if (!response.ok) return null;

    const data = await response.json();
    return (data?.order as Order) ?? null;
  } catch {
    return null;
  }
}

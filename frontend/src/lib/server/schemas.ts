import { z } from 'zod';

export const CheckoutItemSchema = z
  .object({
    productId: z
      .string()
      .trim()
      .min(1, 'productId requerido')
      .max(128, 'productId demasiado largo')
      .regex(/^[a-zA-Z0-9_-]+$/, 'productId inválido'),
    size: z.string().trim().min(1, 'Talla requerida').max(32, 'Talla inválida'),
    quantity: z.number().int('La cantidad debe ser entera').min(1, 'Mínimo 1 unidad').max(20, 'Máximo 20 unidades por prenda'),
  })
  .strict();

export const CreatePaymentIntentSchema = z
  .object({
    items: z
      .array(CheckoutItemSchema)
      .min(1, 'La cesta no puede estar vacía')
      .max(50, 'Demasiados artículos en la cesta'),
    discountCode: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9_-]+$/, 'Código de descuento inválido')
      .optional(),
  })
  .strict();

export const CreateOrderSchema = z
  .object({
    paymentIntentId: z
      .string()
      .trim()
      .regex(/^pi_[a-zA-Z0-9_]{8,128}$/, 'paymentIntentId inválido'),
    email: z.string().trim().email('Email inválido').max(254),
    shipping_name: z.string().trim().min(2, 'Nombre requerido').max(120),
    shipping_address: z.string().trim().min(4, 'Dirección requerida').max(200),
    shipping_city: z.string().trim().min(2, 'Ciudad requerida').max(100),
    shipping_zip: z.string().trim().regex(/^[0-9]{5}$/, 'Código postal inválido (5 dígitos)'),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const ContactSchema = z
  .object({
    name: z.string().trim().min(2, 'Nombre requerido').max(120),
    email: z.string().trim().email('Email inválido').max(254),
    subject: z.string().trim().min(2, 'Asunto requerido').max(160),
    message: z.string().trim().min(5, 'Mensaje demasiado corto').max(3000),
  })
  .strict();

export const OrderQuerySchema = z
  .object({
    id: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/, 'ID de pedido inválido'),
    token: z.string().trim().min(10).max(512).optional(),
  })
  .strict();

export const MetadataCompactItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    s: z.string().min(1).max(32),
    q: z.number().int().min(1).max(20),
    u: z.number().int().min(1),
  })
  .strict();

export const StripeMetadataSummarySchema = z.object({
  currency: z.literal('eur'),
  subtotalCents: z.coerce.number().int().min(0),
  discountCents: z.coerce.number().int().min(0),
  shippingCents: z.coerce.number().int().min(0),
  totalCents: z.coerce.number().int().min(50),
  discountCode: z.string().max(32).optional(),
  userId: z.string().max(128).optional(),
});

export type CreatePaymentIntentInput = z.infer<typeof CreatePaymentIntentSchema>;
export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;
export type ContactInput = z.infer<typeof ContactSchema>;

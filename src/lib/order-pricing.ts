import {
  FREE_SHIPPING_OVER,
  GIFT_WRAP,
  PROMO_CODE,
  PROMO_RATE,
  SHIPPING,
  products,
} from "./catalog.ts";

export type PricedOrderLine = {
  slug: string;
  sizeId: string;
  qty: number;
};

export type OrderPricing = {
  subtotal: number;
  discount: number;
  shipping: number;
  wrap: number;
  total: number;
  promoOn: boolean;
};

export function calculateOrderPricing(
  items: PricedOrderLine[],
  giftWrap: boolean,
  promoCode: string,
): OrderPricing | null {
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) return null;

  let subtotal = 0;
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 20) return null;
    const product = products.find((candidate) => candidate.slug === item.slug);
    const size = product?.sizes.find((candidate) => candidate.id === item.sizeId);
    if (!size) return null;
    subtotal += size.price * item.qty;
    if (!Number.isSafeInteger(subtotal)) return null;
  }

  const promoOn = promoCode.trim().toUpperCase() === PROMO_CODE;
  const discount = promoOn ? Math.round(subtotal * PROMO_RATE) : 0;
  const afterDiscount = subtotal - discount;
  const shipping = afterDiscount >= FREE_SHIPPING_OVER || afterDiscount === 0 ? 0 : SHIPPING;
  const wrap = giftWrap ? GIFT_WRAP : 0;
  const total = afterDiscount + shipping + wrap;
  if (!Number.isSafeInteger(total) || total < 0 || total > 200_000) return null;

  return { subtotal, discount, shipping, wrap, total, promoOn };
}

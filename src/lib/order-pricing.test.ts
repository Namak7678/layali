import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateOrderPricing } from "./order-pricing.ts";

test("prices a valid product and standard shipping from the server catalog", () => {
  const result = calculateOrderPricing([{ slug: "riyadh", sizeId: "50", qty: 1 }], false, "");
  assert.deepEqual(result, {
    subtotal: 380,
    discount: 0,
    shipping: 25,
    wrap: 0,
    total: 405,
    promoOn: false,
  });
});

test("applies the published promo code and gift wrap exactly once", () => {
  const result = calculateOrderPricing([{ slug: "riyadh", sizeId: "50", qty: 1 }], true, "layali10");
  assert.deepEqual(result, {
    subtotal: 380,
    discount: 38,
    shipping: 25,
    wrap: 25,
    total: 392,
    promoOn: true,
  });
});

test("removes shipping when the discounted subtotal reaches the free-shipping threshold", () => {
  const result = calculateOrderPricing([{ slug: "riyadh", sizeId: "100", qty: 1 }], false, "");
  assert.equal(result?.shipping, 0);
  assert.equal(result?.total, 560);
});

test("does not grant a discount for an invalid promo code", () => {
  const result = calculateOrderPricing([{ slug: "riyadh", sizeId: "50", qty: 1 }], false, "NOT-A-CODE");
  assert.equal(result?.discount, 0);
  assert.equal(result?.total, 405);
});

test("rejects unknown products, sizes, and invalid quantities", () => {
  assert.equal(calculateOrderPricing([{ slug: "unknown", sizeId: "50", qty: 1 }], false, ""), null);
  assert.equal(calculateOrderPricing([{ slug: "riyadh", sizeId: "missing", qty: 1 }], false, ""), null);
  assert.equal(calculateOrderPricing([{ slug: "riyadh", sizeId: "50", qty: 0 }], false, ""), null);
  assert.equal(calculateOrderPricing([{ slug: "riyadh", sizeId: "50", qty: 21 }], false, ""), null);
});

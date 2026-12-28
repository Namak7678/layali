import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expectedMoyasarAmountHalalas,
  isVerifiedMoyasarPayment,
} from "./moyasar-payment.ts";

const validPayment = {
  id: "pay_test_123",
  status: "paid",
  amount: 12500,
  currency: "SAR",
};

test("converts a SAR order total into exact halalas", () => {
  assert.equal(expectedMoyasarAmountHalalas(125), 12500);
  assert.equal(expectedMoyasarAmountHalalas("12.50"), 1250);
});

test("rejects invalid order totals", () => {
  assert.equal(expectedMoyasarAmountHalalas(0), null);
  assert.equal(expectedMoyasarAmountHalalas(-1), null);
  assert.equal(expectedMoyasarAmountHalalas("not-a-number"), null);
  assert.equal(expectedMoyasarAmountHalalas(1.005), null);
});

test("accepts only the exact paid Moyasar transaction for the order", () => {
  assert.equal(isVerifiedMoyasarPayment(validPayment, "pay_test_123", 12500), true);
});

test("rejects a different payment id", () => {
  assert.equal(isVerifiedMoyasarPayment(validPayment, "pay_test_other", 12500), false);
});

test("rejects unpaid or non-SAR payments", () => {
  assert.equal(
    isVerifiedMoyasarPayment({ ...validPayment, status: "initiated" }, "pay_test_123", 12500),
    false,
  );
  assert.equal(
    isVerifiedMoyasarPayment({ ...validPayment, currency: "USD" }, "pay_test_123", 12500),
    false,
  );
});

test("rejects an amount that does not exactly match the database order total", () => {
  assert.equal(
    isVerifiedMoyasarPayment({ ...validPayment, amount: 12499 }, "pay_test_123", 12500),
    false,
  );
});

test("rejects malformed provider responses", () => {
  assert.equal(isVerifiedMoyasarPayment(null, "pay_test_123", 12500), false);
  assert.equal(
    isVerifiedMoyasarPayment({ ...validPayment, amount: "NaN" }, "pay_test_123", 12500),
    false,
  );
});

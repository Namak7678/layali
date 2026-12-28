export type MoyasarPayment = {
  id?: unknown;
  status?: unknown;
  amount?: unknown;
  currency?: unknown;
};

export function expectedMoyasarAmountHalalas(totalSar: number | string): number | null {
  const sar = typeof totalSar === "number" ? totalSar : Number(totalSar);
  if (!Number.isFinite(sar) || sar <= 0) return null;
  const halalas = Math.max(100, Math.round(sar * 100));
  if (!Number.isSafeInteger(halalas)) return null;
  return halalas;
}

export function isVerifiedMoyasarPayment(
  payment: unknown,
  expectedPaymentId: string,
  expectedAmountHalalas: number,
): payment is MoyasarPayment {
  if (!payment || typeof payment !== "object") return false;
  const candidate = payment as MoyasarPayment;
  const amount = typeof candidate.amount === "number" ? candidate.amount : Number(candidate.amount);
  return (
    candidate.id === expectedPaymentId &&
    candidate.status === "paid" &&
    candidate.currency === "SAR" &&
    Number.isSafeInteger(amount) &&
    amount === expectedAmountHalalas
  );
}

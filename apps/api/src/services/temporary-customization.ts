import { createHash } from "node:crypto";
import { getCustomizationOptions } from "@hour-coffee/shared";
import type { Prisma } from "@prisma/client";

export const customizationInvoiceFilter = {
  paymentStatus: { in: ["RECEIPT_UPLOADED", "VERIFIED"] },
  status: { not: "CANCELLED" },
  voidedAt: null,
  quotation: { status: "GENERATED_INVOICE", voidedAt: null }
} satisfies Prisma.InvoiceWhereInput;

export function temporaryCustomizationHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function isTemporaryCustomizationToken(token: string) {
  return /^hc1_[A-Za-z0-9_-]{32}$/.test(token);
}

export function invoiceCustomizationOptions(metadata: Prisma.JsonValue) {
  const snapshot = (metadata ?? {}) as { quotation?: Parameters<typeof getCustomizationOptions>[0] };
  return getCustomizationOptions(snapshot.quotation ?? {});
}

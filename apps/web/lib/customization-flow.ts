import type { QuotationData } from "../types/quotation";
import { getCustomizationOptions, type CustomizationOption } from "@hour-coffee/shared";

export type CustomerCustomizationStep = "details" | CustomizationOption | "finish";

export function getCustomerCustomizationSteps(quotation: QuotationData): CustomerCustomizationStep[] {
  return ["details", ...getCustomizationOptions(quotation), "finish"];
}

import { assertQuotationEditable, QuotationReadOnlyError } from "../utils/quotation-edit-lock";
import { randomBytes, randomUUID } from "node:crypto";
import { validateChargeInput } from "./admin-quotation-extra-charges";
import { InvoiceItemType, InvoiceStatus, PaymentStatus, Prisma, QuotationStatus } from "@prisma/client";
import { Router } from "express";
import { cloudinaryFolders, deleteCloudinaryImage, deleteCloudinaryPdf, uploadCloudinaryBuffer } from "../services/cloudinary.service";
import { archiveGoogleEvent } from "../services/google-event-archive";
import { CART_SELECTION_ERROR, hasCartAddonConflict } from "../utils/addons";
import { toInvoicePayload } from "../utils/invoice-payload";
import { parseMultipartRequest } from "../utils/multipart";
import { calculatePricing, hasValidServiceDates } from "../utils/invoice-pricing";
import { calculateQuotationPricing, getServiceHoursExact } from "../utils/pricing";
import { calculateQuotationPricing as calculatePackagePricing, getQuotationPackageInput } from "@hour-coffee/shared";
import { prisma } from "../utils/prisma";
import { sendNotification } from "../services/notifications";
import { toQuotationPayload } from "./quotations";
import { validateAndNormalizeDrinkSelections } from "../utils/drink-selection";
import { assertValidInvoiceStatePair, assertValidInvoiceTransition, assertValidQuotationTransition, canQuotationCreateInvoice } from "../utils/state-machine";

export const adminRecordRoutes = Router();

const quotationStatuses = new Set<QuotationStatus>(["PENDING_APPROVAL", "GENERATED_INVOICE", "COMPLETED"]);
const invoiceStatuses = new Set<InvoiceStatus>(["DRAFT", "SUBMITTED", "PENDING_PAYMENT_REVIEW", "PAID", "CONFIRMED", "CANCELLED"]);
const paymentStatuses = new Set<PaymentStatus>(["UNPAID", "RECEIPT_UPLOADED", "VERIFIED", "REJECTED"]);

function toJsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function useInvoiceServiceTiming(data: any) {
  data.invoiceServiceTiming = true;
  delete data.totalCups;
  delete data.serviceDuration;
  if (Array.isArray(data.serviceDates)) data.serviceDates = data.serviceDates.map((date: any) => ({ ...date, durationMode: undefined }));
}

function validateQuotationFields(data: any, allowSimplifiedQuotation = false): string | null {
  if (!String(data.customer?.name ?? "").trim()) return "Customer name is required.";
  if (!/^\S+@\S+\.\S+$/.test(String(data.customer?.email ?? ""))) return "A valid customer email is required.";
  if (!/\d/.test(String(data.customer?.phone ?? ""))) return "A customer phone number containing numbers is required.";
  if (!allowSimplifiedQuotation && !String(data.customer?.billingAddress ?? "").trim()) return "Billing address is required.";
  if (!String(data.location ?? "").trim()) return "Event address is required.";
  if (!allowSimplifiedQuotation && !String(data.eventType ?? "").trim()) return "Event type is required.";
  if (data.invoiceServiceTiming && !hasValidServiceDates(data.serviceDates)) return "Each service date must have at least 50 cups.";
  const hasQuotationLevelSettings = data.totalCups !== undefined || data.serviceDuration !== undefined;
  if (hasQuotationLevelSettings && (!Number.isInteger(Number(data.totalCups)) || Number(data.totalCups) < 50)) return "Minimum order is 50 cups.";
  if (hasQuotationLevelSettings && data.serviceDuration !== "HALF_DAY" && data.serviceDuration !== "FULL_DAY") return "Choose Half Day or Full Day service duration.";
  if ((data.serviceDates ?? []).some((date: any) => date.durationMode
    ? date.durationMode !== "HALF_DAY" && date.durationMode !== "FULL_DAY"
    : !/^\d{2}:\d{2}$/.test(date.startTime) || !/^\d{2}:\d{2}$/.test(date.endTime) || date.endTime <= date.startTime)) return "Every service date must have a valid duration or time range.";
  const discount = Number(data.discountPercent);
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) return "Discount percent must be between 0 and 100.";
  return null;
}

function changedFields(before: any, after: any, keys: string[]): string[] {
  return keys.filter((key) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
}

// The UI uses stable metadata IDs; relational IDs are assigned inside the save transaction.
function validateQuotationEdits(data: any, current: any): string | null {
  if (!Array.isArray(data.serviceDates) || !data.serviceDates.length) return "Select at least one service date.";
  const ids = new Set<string>();
  const dates = new Set<string>();
  for (const date of data.serviceDates) {
    if (!date.id || ids.has(date.id) || !/^\d{4}-\d{2}-\d{2}$/.test(date.serviceDate) || dates.has(date.serviceDate)
      || !Number.isFinite(new Date(date.serviceDate).getTime()) || new Date(date.serviceDate).toISOString().slice(0, 10) !== date.serviceDate) return "Service dates must be valid and unique.";
    ids.add(date.id); dates.add(date.serviceDate);
  }
  const stored = toQuotationPayload(current);
  data.pricingSnapshot = stored.pricingSnapshot;
  data.extraCharges ??= stored.extraCharges;
  if (!Array.isArray(data.extraCharges)) return "Invalid extra charges.";
  const chargeIds = new Set<string>();
  for (const charge of data.extraCharges) {
    const validated = validateChargeInput(charge);
    if (validated.error) return validated.error;
    if (typeof charge.id !== "string" || chargeIds.has(charge.id)) return "Extra charge IDs must be unique.";
    if (!charge.id.startsWith("pending-") && !stored.extraCharges.some((item: any) => item.id === charge.id)) return "Extra charge does not belong to this quotation.";
    chargeIds.add(charge.id);
    const assigned = charge.appliesToAllDates === true ? [] : charge.serviceDateIds ?? [];
    if (!Array.isArray(assigned) || assigned.some((id: string) => !ids.has(id))) return "Choose only dates selected for this quotation; update charges for removed dates.";
    if (charge.appliesToAllDates === false && !assigned.length) return "Choose at least one date for each specific-date charge.";
    charge.serviceDateIds = charge.appliesToAllDates === true ? [] : [...new Set(assigned)];
    charge.appliesToAllDates = !charge.serviceDateIds.length;
    charge.title = validated.charge!.title;
    charge.description = validated.charge!.description;
    charge.amount = Number(validated.charge!.amount);
  }
  // The saved package amount is authoritative. Reprice only if its service inputs change.
  const original = current.metadata ?? {};
  if (original.packageSnapshot) {
    data.packageSnapshot = { ...original.packageSnapshot };
    data.packageCode = original.packageCode;
    data.cartStyle = original.cartStyle;
    data.selectedOptions = original.selectedOptions;
    const before = getQuotationPackageInput(original);
    const after = getQuotationPackageInput(data);
    if (before && after && (data.invoiceServiceTiming || before.totalCups !== after.totalCups || before.serviceDuration !== after.serviceDuration || before.selectedDates.length !== after.selectedDates.length)) {
      const packagePricing = calculatePackagePricing(after);
      data.packageSnapshot.price = packagePricing.subtotal;
      data.packageSnapshot.extendedDayCharge = packagePricing.extendedDayCharge;
    }
  }
  return null;
}

function invoiceItems(pricing: ReturnType<typeof calculatePricing>) {
  return [
    {
      itemType: "COFFEE_SERVICE" as InvoiceItemType,
      name: "Coffee Catering",
      description: "Americano, Cafe Latte, Dark Chocolate, Lemonade",
      quantity: 1,
      unitPrice: pricing.baseAmount,
      amount: pricing.baseAmount
    },
    ...(pricing.extraBaristaFee > 0 ? [{ itemType: "EXTRA_BARISTA" as InvoiceItemType, name: "Extra Barista", description: "Extra barista fee based on service hours", quantity: 1, unitPrice: pricing.extraBaristaFee, amount: pricing.extraBaristaFee }] : []),
    ...(pricing.totalExtraServingHourFee > 0 ? [{ itemType: "EXTRA_SERVING_HOUR" as InvoiceItemType, name: "Extra Serving Hour", description: "Automatically calculated per service date below 100 cups", quantity: 1, unitPrice: pricing.totalExtraServingHourFee, amount: pricing.totalExtraServingHourFee, metadata: toJsonValue({ breakdown: pricing.extraServingHoursByDate }) }] : []),
    ...(pricing.machineRentalFee > 0 ? [{ itemType: "MACHINE_RENTAL" as InvoiceItemType, name: "Machine Rental", description: "Additional coffee machine rental", quantity: 1, unitPrice: pricing.machineRentalFee, amount: pricing.machineRentalFee }] : []),
    ...(pricing.addonTotal + pricing.cupSleeveFee + pricing.cupStickerFee > 0 ? [{
      itemType: "ADDON" as InvoiceItemType,
      name: "Add-ons",
      description: "Selected quotation add-ons",
      quantity: 1,
      unitPrice: pricing.addonTotal + pricing.cupSleeveFee + pricing.cupStickerFee,
      amount: pricing.addonTotal + pricing.cupSleeveFee + pricing.cupStickerFee
    }] : [])
  ];
}

adminRecordRoutes.post("/quotations/:quotationNo/preview", async (req, res, next) => {
  try {
    const data = req.body;
    if (data.invoiceServiceTiming) useInvoiceServiceTiming(data);
    const current = await prisma.quotation.findUnique({ where: { quotationNo: req.params.quotationNo }, include: { extraCharges: { include: { dates: { include: { quotationDate: true } } } } } });
    if (!current) return res.status(404).json({ error: "Quotation not found." });
    const editError = validateQuotationEdits(data, current);
    if (editError) return res.status(400).json({ error: editError });

    const fieldError = validateQuotationFields(data, true);
    if (fieldError) return res.status(400).json({ error: fieldError });
    const normalizedDrinks = await validateAndNormalizeDrinkSelections(data, true);
    if (normalizedDrinks.error || !normalizedDrinks.data) return res.status(400).json({ error: normalizedDrinks.error });
    if (hasCartAddonConflict(data.selectedAddons)) return res.status(400).json({ error: CART_SELECTION_ERROR });

    const pricedData = normalizedDrinks.data;
    const pricing = calculateQuotationPricing(pricedData, data.extraCharges ?? []);
    const packageInput = getQuotationPackageInput(pricedData);
    const packageBreakdown = packageInput ? calculatePackagePricing(packageInput) : null;
    res.json({ ...pricedData, pricingSnapshot: { packageAmount: pricing.packageAmount, subtotal: pricing.subtotal, discountAmount: pricing.discountAmount, total: pricing.total, ...(packageBreakdown ? { cupRate: packageBreakdown.cupRate, cupRevenue: packageBreakdown.cupRevenue, sleeveCharge: packageBreakdown.sleeveCharge, selectionCharge: packageBreakdown.selectionCharge, extensionLabor: packageBreakdown.extensionLabor, preTravelSubtotal: packageBreakdown.preTravelSubtotal, travel: packageBreakdown.travel } : {}) }, pricingBreakdown: { requiredBaristas: pricing.requiredBaristas, extraBaristas: pricing.extraBaristas, extraBaristaFee: pricing.extraBaristaFee, fullDayBaristaFeesByDate: pricing.fullDayBaristaFeesByDate, extraServingHoursByDate: pricing.extraServingHoursByDate, extraServingHourRate: pricing.extraServingHourRate, extraServingHourFeeByDate: pricing.extraServingHourFeeByDate, totalExtraServingHourFee: pricing.totalExtraServingHourFee } });
  } catch (error) {
    next(error);
  }
});

adminRecordRoutes.patch("/quotations/:quotationNo", async (req, res, next) => {
  let newPdfPublicId: string | undefined;
  try {
    const locked = await prisma.quotation.findUnique({ where: { quotationNo: req.params.quotationNo }, include: { invoices: { select: { id: true } } } });
    if (locked && (locked.status !== "PENDING_APPROVAL" || locked.invoices.length)) return res.status(409).json({ error: "This quotation has an invoice and is read-only." });
    const multipart = await parseMultipartRequest(req, 30 * 1024 * 1024);
    const data = JSON.parse(multipart.fields.payload ?? "{}");
    const pdfFile = multipart.files.find((file) => file.fieldName === "quotationPdf");
    delete data.invoiceServiceTiming;
    if (!pdfFile || pdfFile.mimeType !== "application/pdf") return res.status(400).json({ error: "A regenerated quotation PDF is required." });

    const current = await prisma.quotation.findUnique({
      where: { quotationNo: req.params.quotationNo },
      include: { customer: true, dates: true, invoices: { select: { id: true } }, extraCharges: { orderBy: { createdAt: "asc" }, include: { dates: { include: { quotationDate: true } } } } }
    });
    if (!current) return res.status(404).json({ error: "Quotation not found" });
    if (data.status !== "PENDING_APPROVAL" || !quotationStatuses.has(data.status)) return res.status(400).json({ error: "Quotation edits must remain in Pending Approval." });
    if (current.invoices.length || current.status !== "PENDING_APPROVAL") {
      return res.status(409).json({ error: "This quotation is locked or has an invoice and can no longer be edited." });
    }
    const quotationNo = String(data.quotationNo ?? "").trim().toUpperCase();
    let updated;
    {
      const fieldError = validateQuotationFields(data, true);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const editError = validateQuotationEdits(data, current);
      if (editError) return res.status(400).json({ error: editError });
      const normalizedDrinks = await validateAndNormalizeDrinkSelections(data, true);
      if (normalizedDrinks.error || !normalizedDrinks.data) return res.status(400).json({ error: normalizedDrinks.error });
      if (hasCartAddonConflict(data.selectedAddons)) return res.status(400).json({ error: CART_SELECTION_ERROR });

      const pricedData = normalizedDrinks.data;
      const pricing = calculateQuotationPricing(pricedData, data.extraCharges);
      if (!/^Q\d{5}$/.test(quotationNo)) return res.status(400).json({ error: "Quotation number must use the format Q00001." });
      const pdfUpload = await uploadCloudinaryBuffer(pdfFile, cloudinaryFolders.quotationPdfs, `${quotationNo}-${Date.now()}.pdf`);
      if (!pdfUpload) throw new Error("Unable to upload quotation PDF.");
      newPdfPublicId = pdfUpload?.cloudinaryPublicId;
      const summaryFields = changedFields({ ...(current.metadata as object), extraCharges: toQuotationPayload(current).extraCharges }, data, ["quotationNo", "customer", "location", "fullAddress", "eventType", "customEventType", "serviceDates", "drinkOrders", "selectedAddons", "hasCupStickers", "hasCupSleeves", "discountPercent", "status", "extraCharges"]);
      const metadata = { ...pricedData, extraCharges: undefined, quotationNo, pricingSnapshot: { packageAmount: pricing.packageAmount, subtotal: pricing.subtotal, discountAmount: pricing.discountAmount, total: pricing.total }, pricingBreakdown: { requiredBaristas: pricing.requiredBaristas, extraBaristas: pricing.extraBaristas, extraBaristaFee: pricing.extraBaristaFee, fullDayBaristaFeesByDate: pricing.fullDayBaristaFeesByDate, extraServingHoursByDate: pricing.extraServingHoursByDate, extraServingHourRate: pricing.extraServingHourRate, extraServingHourFeeByDate: pricing.extraServingHourFeeByDate, totalExtraServingHourFee: pricing.totalExtraServingHourFee } };

      const dateDatabaseIds = new Map<string, string>(pricedData.serviceDates.map((date: any) => [date.id, randomUUID()]));
      updated = await prisma.$transaction(async (tx) => {
        await assertQuotationEditable(tx, current.id);
        await tx.customizationFile.updateMany({ where: { quotationDateId: { in: current.dates.map((date) => date.id) } }, data: { quotationDateId: null } });
        await tx.quotationDate.deleteMany({ where: { quotationId: current.id } });
        await tx.quotationAddon.deleteMany({ where: { quotationId: current.id } });
        await tx.customer.update({
          where: { id: current.customerId },
          data: {
            name: data.customer.name.trim(), phone: data.customer.phone, email: data.customer.email.trim(),
            companyName: data.customer.companyName || current.customer.companyName || null,
            companyRegNo: data.customer.companyRegNo || current.customer.companyRegNo || null,
            billingAddress: data.customer.billingAddress || current.customer.billingAddress || ""
          }
        });
        const result = await tx.quotation.update({
          where: { id: current.id },
          data: {
            quotationNo,
            status: data.status,
            location: data.location.startsWith("Others") ? data.fullAddress || data.location : data.location,
            eventType: data.eventType === "Others" ? data.customEventType || data.eventType : data.eventType,
            subtotalAmount: pricing.subtotal, discountPercent: data.discountPercent || 0,
            discountAmount: pricing.discountAmount, totalAmount: pricing.total,
            quotationPdfUrl: pdfUpload?.fileUrl ?? current.quotationPdfUrl,
            quotationPdfPublicId: pdfUpload?.cloudinaryPublicId ?? current.quotationPdfPublicId,
            metadata: toJsonValue(metadata),
            dates: { create: pricedData.serviceDates.map((date: any) => ({
              id: dateDatabaseIds.get(date.id),
              serviceDate: new Date(`${date.serviceDate}T12:00:00Z`), cups: Number(date.cups || 0),
              serviceStartTime: date.startTime, serviceEndTime: date.endTime,
              serviceHours: getServiceHoursExact(date), baristaCount: pricing.perDate.find((entry) => entry.date === date.serviceDate)?.requiredBaristas ?? 0, extraBaristaFee: pricing.perDate.find((entry) => entry.date === date.serviceDate)?.extraBaristaFee ?? 0, distributionMode: pricedData.drinkDistributionModeByDate[date.id],
            })) },
            addons: { create: [
              ...pricedData.selectedAddons.map((addon: any) => ({ name: addon.name, price: addon.price || 0, isIncluded: !!addon.isIncluded, metadata: toJsonValue(addon) })),
              ...(pricedData.hasCupStickers ? [{ name: "Custom Cup Stickers", price: pricing.cupStickerFee, isIncluded: false, metadata: toJsonValue(pricedData.customizationOptions?.sticker ?? {}) }] : []),
              ...(pricedData.hasCupSleeves ? [{ name: "Custom Cup Sleeves", price: pricing.cupSleeveFee, isIncluded: false, metadata: toJsonValue(pricedData.customizationOptions?.sleeve ?? {}) }] : [])
            ] },
            statusHistory: { create: { fromStatus: current.status, toStatus: data.status, changedBy: "admin", changeSummary: `Edited: ${summaryFields.join(", ") || "quotation details"}.` } }
          },
          include: { invoices: { select: { id: true } }, extraCharges: { orderBy: { createdAt: "asc" }, include: { dates: { include: { quotationDate: true } } } }, statusHistory: { orderBy: { createdAt: "desc" } } }
        });
        await tx.quotationExtraCharge.deleteMany({ where: { quotationId: current.id, id: { in: toQuotationPayload(current).extraCharges.filter((existing: any) => !data.extraCharges.some((charge: any) => charge.id === existing.id)).map((charge: any) => charge.id) } } });
        for (const charge of data.extraCharges) {
          const values = { title: charge.title, description: charge.description || null, amount: charge.amount };
          const saved = charge.id.startsWith("pending-")
            ? await tx.quotationExtraCharge.create({ data: { ...values, quotationId: current.id } })
            : await tx.quotationExtraCharge.update({ where: { id: charge.id }, data: values });
          await tx.quotationExtraChargeDate.deleteMany({ where: { extraChargeId: saved.id } });
          if (charge.serviceDateIds.length) await tx.quotationExtraChargeDate.createMany({ data: charge.serviceDateIds.map((id: string) => ({ extraChargeId: saved.id, quotationDateId: dateDatabaseIds.get(id)! })) });
        }
        return tx.quotation.findUniqueOrThrow({ where: { id: result.id }, include: { invoices: { select: { id: true } }, extraCharges: { orderBy: { createdAt: "asc" }, include: { dates: { include: { quotationDate: true } } } }, statusHistory: { orderBy: { createdAt: "desc" } } } });
      });
    }
    void deleteCloudinaryPdf(current.quotationPdfPublicId).catch(() => undefined);
    res.json(toQuotationPayload(updated));
  } catch (error) {
    if (newPdfPublicId) void deleteCloudinaryPdf(newPdfPublicId).catch(() => undefined);
    if (error instanceof QuotationReadOnlyError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

adminRecordRoutes.post("/quotations/:quotationNo/generate-invoice", async (req, res, next) => {
  let uploadedPdfPublicId: string | undefined;
  try {
    const multipart = await parseMultipartRequest(req, 30 * 1024 * 1024);
    const payload = JSON.parse(multipart.fields.payload ?? "{}");
    const data = payload.quotation;
    const pdfFile = multipart.files.find((file) => file.fieldName === "invoicePdf");
    if (!pdfFile || pdfFile.mimeType !== "application/pdf") return res.status(400).json({ error: "The final invoice PDF is required." });
    if (!data || data.quotationNo !== req.params.quotationNo) return res.status(400).json({ error: "The confirmed quotation reference is invalid." });
    useInvoiceServiceTiming(data);
    if (payload.eventArea !== "Selangor" && payload.eventArea !== "Others") return res.status(400).json({ error: "Choose a valid event area." });
    if (payload.eventArea === "Others" && !String(payload.eventAreaOther ?? "").trim()) return res.status(400).json({ error: "Other event area is required." });
    if (!String(payload.eventAddress ?? "").trim()) return res.status(400).json({ error: "Event address is required." });

    const current = await prisma.quotation.findUnique({
      where: { quotationNo: req.params.quotationNo },
      include: { customer: true, dates: true, invoices: { select: { invoiceNo: true } }, extraCharges: { orderBy: { createdAt: "asc" }, include: { dates: { include: { quotationDate: true } } } } }
    });
    if (!current) return res.status(404).json({ error: "Quotation not found." });
    if (current.invoices.length) return res.status(409).json({ error: "An invoice already exists for this quotation.", invoiceNo: current.invoices[0].invoiceNo });
    const invoiceGuard = canQuotationCreateInvoice(current.status);
    if (!invoiceGuard.allowed) return res.status(409).json({ error: invoiceGuard.reason });

    const editError = validateQuotationEdits(data, current);
    if (editError) return res.status(400).json({ error: editError });
    const fieldError = validateQuotationFields(data, true);
    if (fieldError) return res.status(400).json({ error: fieldError });
    const normalizedDrinks = await validateAndNormalizeDrinkSelections(data, true);
    if (normalizedDrinks.error || !normalizedDrinks.data) return res.status(400).json({ error: normalizedDrinks.error });
    if (hasCartAddonConflict(data.selectedAddons)) return res.status(400).json({ error: CART_SELECTION_ERROR });

    const confirmed = normalizedDrinks.data;
    const pricing = calculateQuotationPricing(confirmed, confirmed.extraCharges ?? []);
    const confirmedPackageInput = getQuotationPackageInput(confirmed);
    const confirmedPackageBreakdown = confirmedPackageInput ? calculatePackagePricing(confirmedPackageInput) : null;
    confirmed.pricingSnapshot = { packageAmount: pricing.packageAmount, subtotal: pricing.subtotal, discountAmount: pricing.discountAmount, total: pricing.total, ...(confirmedPackageBreakdown ? { cupRate: confirmedPackageBreakdown.cupRate, cupRevenue: confirmedPackageBreakdown.cupRevenue, sleeveCharge: confirmedPackageBreakdown.sleeveCharge, selectionCharge: confirmedPackageBreakdown.selectionCharge, extensionLabor: confirmedPackageBreakdown.extensionLabor, preTravelSubtotal: confirmedPackageBreakdown.preTravelSubtotal, travel: confirmedPackageBreakdown.travel } : {}) };
    confirmed.pricingBreakdown = { requiredBaristas: pricing.requiredBaristas, extraBaristas: pricing.extraBaristas, extraBaristaFee: pricing.extraBaristaFee, fullDayBaristaFeesByDate: pricing.fullDayBaristaFeesByDate, extraServingHoursByDate: pricing.extraServingHoursByDate, extraServingHourRate: pricing.extraServingHourRate, extraServingHourFeeByDate: pricing.extraServingHourFeeByDate, totalExtraServingHourFee: pricing.totalExtraServingHourFee };

    const invoiceNo = String(payload.invoiceNo ?? "").trim().toUpperCase();
    if (!/^A\d{5}$/.test(invoiceNo)) return res.status(400).json({ error: "Invoice number must use the format A00001." });
    const pdfUpload = await uploadCloudinaryBuffer(pdfFile, cloudinaryFolders.invoicePdfs, `${invoiceNo}-${Date.now()}.pdf`);
    if (!pdfUpload) throw new Error("Unable to upload invoice PDF.");
    uploadedPdfPublicId = pdfUpload.cloudinaryPublicId;

    const metadata = toJsonValue({
      invoiceNo,
      invoiceStatus: "SUBMITTED",
      paymentStatus: "UNPAID",
      quotation: confirmed,
      eventArea: payload.eventArea,
      eventAreaOther: payload.eventArea === "Others" ? String(payload.eventAreaOther).trim() : "",
      eventAddress: String(payload.eventAddress).trim(),
      confirmedAt: new Date().toISOString(),
      confirmedBy: "admin"
    });
    const itemData = [
      { itemType: "COFFEE_SERVICE" as InvoiceItemType, name: confirmed.packageSnapshot?.name || "Coffee Catering", description: confirmed.packageSnapshot?.perks?.map((perk: any) => perk.name).join(", ") || "Confirmed quotation package", quantity: 1, unitPrice: pricing.packageAmount, amount: pricing.packageAmount },
      ...(confirmed.extraCharges ?? []).map((charge: any) => ({ itemType: "OTHER" as InvoiceItemType, name: charge.title, description: charge.description || null, quantity: 1, unitPrice: Number(charge.amount), amount: Number(charge.amount), metadata: toJsonValue({ serviceDateIds: charge.serviceDateIds ?? [], appliesToAllDates: charge.appliesToAllDates ?? true }) }))
    ];
    const invoice = await prisma.$transaction(async (tx) => {
      const lockedQuotation = await assertQuotationEditable(tx, current.id);
      const lockedGuard = canQuotationCreateInvoice(lockedQuotation.status);
      if (!lockedGuard.allowed) throw new QuotationReadOnlyError(lockedGuard.reason);
      assertValidQuotationTransition(lockedQuotation.status, "GENERATED_INVOICE");
      const quotationMetadata = (lockedQuotation.metadata ?? {}) as Record<string, unknown>;
      const created = await tx.invoice.create({
        data: {
          invoiceNo, quotationId: current.id, customerId: current.customerId,
          status: "SUBMITTED", paymentStatus: "UNPAID", eventAddress: String(payload.eventAddress).trim(),
          finalSubtotalAmount: pricing.subtotal, finalDiscountAmount: pricing.discountAmount, finalTotalAmount: pricing.total,
          invoicePdfUrl: pdfUpload.fileUrl, invoicePdfPublicId: pdfUpload.cloudinaryPublicId, metadata,
          items: { create: itemData },
        },
        include: { paymentReceipts: true, customizationFiles: true, invoiceFiles: true }
      });
      await tx.quotation.update({ where: { id: current.id }, data: { status: "GENERATED_INVOICE", metadata: toJsonValue({ ...quotationMetadata, portalToken: typeof quotationMetadata.portalToken === "string" ? quotationMetadata.portalToken : randomBytes(32).toString("base64url") }), statusHistory: { create: { fromStatus: lockedQuotation.status, toStatus: "GENERATED_INVOICE", changedBy: "admin", changeSummary: `Generated invoice ${invoiceNo}.` } } } });
      await archiveGoogleEvent({ invoice: created, files: [{ ...pdfFile, slot: "invoice-pdf" }] });
      return created;
    }, { timeout: 120_000 });
    res.status(201).json(toInvoicePayload(invoice));
  } catch (error) {
    if (uploadedPdfPublicId) void deleteCloudinaryPdf(uploadedPdfPublicId).catch(() => undefined);
    if (error instanceof QuotationReadOnlyError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

adminRecordRoutes.post("/quotations/:quotationNo/portal", async (req, res, next) => {
  try {
    const quotation = await prisma.quotation.findUnique({ where: { quotationNo: req.params.quotationNo } });
    if (!quotation) return res.status(404).json({ error: "Quotation not found." });
    if (quotation.status !== "GENERATED_INVOICE" && quotation.status !== "COMPLETED") return res.status(409).json({ error: "Generate the invoice before sharing its customer portal." });
    const invoice = await prisma.invoice.findFirst({ where: { quotationId: quotation.id }, include: { paymentReceipts: { orderBy: { uploadedAt: "desc" }, take: 1 } }, orderBy: { createdAt: "desc" } });
    if (!invoice || !invoice.paymentReceipts.length) return res.status(409).json({ error: "Upload payment receipt to enable the customization link." });
    const metadata = (quotation.metadata && typeof quotation.metadata === "object" && !Array.isArray(quotation.metadata) ? quotation.metadata : {}) as Record<string, unknown>;
    const existing = typeof metadata.portalToken === "string" ? metadata.portalToken : "";
    const token = existing || randomBytes(32).toString("base64url");
    if (!existing) await prisma.quotation.update({ where: { id: quotation.id }, data: { metadata: toJsonValue({ ...metadata, portalToken: token }) } });
    res.json({ quotationNo: quotation.quotationNo, token });
  } catch (error) { next(error); }
});

adminRecordRoutes.post("/invoices/:invoiceNo/receipt", async (req, res, next) => {
  let uploaded: { publicId: string; mimeType: string } | undefined;
  try {
    const invoice = await prisma.invoice.findUnique({ where: { invoiceNo: req.params.invoiceNo } });
    if (!invoice) return res.status(404).json({ error: "Invoice not found." });
    if (invoice.status === "CANCELLED") return res.status(409).json({ error: "This invoice has been cancelled and cannot accept a receipt." });
    const multipart = await parseMultipartRequest(req, 15 * 1024 * 1024);
    const file = multipart.files.find((item) => item.fieldName === "receipt");
    if (!file) return res.status(400).json({ error: "Choose a payment receipt to upload." });
    if (!["application/pdf", "image/jpeg", "image/png"].includes(file.mimeType)) return res.status(400).json({ error: "Payment receipts must be PDF, JPG or PNG files." });
    const upload = await uploadCloudinaryBuffer(file, cloudinaryFolders.receipts, `${invoice.invoiceNo}-${Date.now()}-${file.fileName}`);
    if (!upload) throw new Error("Unable to upload payment receipt.");
    uploaded = { publicId: upload.cloudinaryPublicId, mimeType: upload.mimeType };
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoice.id} FOR UPDATE`;
      const current = await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
      if (current.status === "CANCELLED") throw new QuotationReadOnlyError("This invoice has been cancelled and cannot accept a receipt.");
      await tx.paymentReceipt.create({ data: { invoiceId: invoice.id, fileUrl: upload.fileUrl, cloudinaryPublicId: upload.cloudinaryPublicId, fileName: file.fileName, mimeType: upload.mimeType, status: "RECEIPT_UPLOADED" } });
      await tx.invoice.update({ where: { id: invoice.id }, data: { paymentStatus: "RECEIPT_UPLOADED" } });
      const record = await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id }, include: { paymentReceipts: true, customizationFiles: true, invoiceFiles: true, internalNotes: { orderBy: { createdAt: "desc" } }, statusHistory: { orderBy: { createdAt: "desc" } } } });
      await archiveGoogleEvent({ invoice: record, files: [{ ...file, slot: "payment-receipt" }] });
      return record;
    }, { timeout: 120_000 });
    res.status(201).json(toInvoicePayload(updated));
  } catch (error) {
    if (uploaded) void (uploaded.mimeType === "application/pdf" ? deleteCloudinaryPdf(uploaded.publicId) : deleteCloudinaryImage(uploaded.publicId)).catch(() => undefined);
    if (error instanceof QuotationReadOnlyError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

adminRecordRoutes.patch("/invoices/:invoiceNo", async (req, res, next) => {
  let newPdfPublicId: string | undefined;
  try {
    const multipart = await parseMultipartRequest(req, 30 * 1024 * 1024);
    const data = JSON.parse(multipart.fields.payload ?? "{}");
    const pdfFile = multipart.files.find((file) => file.fieldName === "invoicePdf");
    if (!pdfFile || pdfFile.mimeType !== "application/pdf") return res.status(400).json({ error: "A regenerated invoice PDF is required." });
    if (!invoiceStatuses.has(data.invoiceStatus)) return res.status(400).json({ error: "Invalid invoice status." });
    if (!paymentStatuses.has(data.paymentStatus)) return res.status(400).json({ error: "Invalid payment status." });
    if (!hasValidServiceDates(data.quotation?.serviceDates)) return res.status(400).json({ error: "The invoice service dates are invalid." });
    const fieldError = validateQuotationFields(data.quotation, data.quotation?.invoiceServiceTiming || data.quotation?.serviceDates?.some((date: any) => Boolean(date.durationMode)));
    if (fieldError) return res.status(400).json({ error: fieldError });
    if (!String(data.eventAddress ?? "").trim()) return res.status(400).json({ error: "Event address is required." });
    if (hasCartAddonConflict(data.quotation.selectedAddons)) return res.status(400).json({ error: CART_SELECTION_ERROR });

    const current = await prisma.invoice.findUnique({
      where: { invoiceNo: req.params.invoiceNo },
      include: { paymentReceipts: true, customizationFiles: true, invoiceFiles: true, quotation: { include: { customer: true } } }
    });
    if (!current) return res.status(404).json({ error: "Invoice not found" });
    if (data.paymentStatus !== current.paymentStatus) return res.status(409).json({ error: "Payment status is managed by receipt upload." });
    // State machine guard: single-lifecycle (status, paymentStatus) validation
    // plus a legal transition check from the current pair.
    if (current.status === "CANCELLED") {
      return res.status(409).json({ error: "This invoice has been cancelled and can no longer be edited." });
    }
    try {
      assertValidInvoiceStatePair(data.invoiceStatus, data.paymentStatus);
      assertValidInvoiceTransition(current.status, current.paymentStatus, data.invoiceStatus, data.paymentStatus, { allowSame: true });
    } catch (error) {
      return res.status(409).json({ error: error instanceof Error ? error.message : "Illegal invoice state transition." });
    }
    const invoiceNo = String(data.invoiceNo ?? "").trim().toUpperCase();
    if (!/^A\d{5}$/.test(invoiceNo)) return res.status(400).json({ error: "Invoice number must use the format A00001." });
    const pricing = calculatePricing(data.quotation);
    const pdfUpload = await uploadCloudinaryBuffer(pdfFile, cloudinaryFolders.invoicePdfs, `${invoiceNo}-${Date.now()}.pdf`);
    if (!pdfUpload) throw new Error("Unable to upload invoice PDF.");
    newPdfPublicId = pdfUpload.cloudinaryPublicId;
    const before = (current.metadata && typeof current.metadata === "object" && !Array.isArray(current.metadata) ? current.metadata : {}) as Record<string, unknown>;
    const summaryFields = changedFields(before, data, ["invoiceNo", "quotation", "eventAddress", "dressCode", "customDressCode", "environment", "environmentNotes", "invoiceStatus", "paymentStatus", "invoiceReference"]);
    const { internalNote: _internalNote, ...storedData } = data;
    const metadata = toJsonValue({ ...before, ...storedData, invoiceNo, receiptDataUrl: undefined, pricingSnapshot: { subtotal: pricing.subtotal, discountAmount: pricing.discountAmount, total: pricing.total } });

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${current.id} FOR UPDATE`;
      const latest = await tx.invoice.findUniqueOrThrow({ where: { id: current.id }, select: { updatedAt: true } });
      if (latest.updatedAt.getTime() !== current.updatedAt.getTime()) {
        throw new QuotationReadOnlyError("The invoice has changed. Refresh it before saving.");
      }
      await tx.invoiceItem.deleteMany({ where: { invoiceId: current.id } });
      if (String(data.internalNote ?? "").trim()) {
        await tx.internalNote.create({ data: { invoiceId: current.id, note: String(data.internalNote).trim(), createdBy: "admin" } });
      }
      const record = await tx.invoice.update({
        where: { id: current.id },
        data: {
          invoiceNo,
          status: data.invoiceStatus,
          paymentStatus: data.paymentStatus,
          eventAddress: data.eventAddress || null,
          dressCode: data.dressCode === "Custom" ? data.customDressCode || data.dressCode : data.dressCode || null,
          environmentNotes: [data.environment, data.environmentNotes].filter(Boolean).join(" - ") || null,
          finalSubtotalAmount: pricing.subtotal, finalDiscountAmount: pricing.discountAmount, finalTotalAmount: pricing.total,
          invoicePdfUrl: pdfUpload.fileUrl, invoicePdfPublicId: pdfUpload.cloudinaryPublicId,
          metadata,
          items: { create: invoiceItems(pricing) },
          statusHistory: { create: { fromStatus: current.status, toStatus: data.invoiceStatus, changedBy: "admin", changeSummary: `Edited: ${summaryFields.join(", ") || "invoice details"}.` } }
        },
        include: { paymentReceipts: true, customizationFiles: true, invoiceFiles: true, internalNotes: { orderBy: { createdAt: "desc" } }, statusHistory: { orderBy: { createdAt: "desc" } } }
      });
      await archiveGoogleEvent({ invoice: record, files: [{ ...pdfFile, slot: "invoice-pdf" }] });
      return record;
    }, { timeout: 120_000 });
    void deleteCloudinaryPdf(current.invoicePdfPublicId).catch(() => undefined);
    res.json(toInvoicePayload(updated));
  } catch (error) {
    if (newPdfPublicId) void deleteCloudinaryPdf(newPdfPublicId).catch(() => undefined);
    if (error instanceof QuotationReadOnlyError) return res.status(409).json({ error: error.message });
    next(error);
  }
});

import { randomBytes, timingSafeEqual } from "node:crypto";
import { customizationOptions, type CustomizationOption } from "@hour-coffee/shared";
import { Router } from "express";
import { customizationInvoiceFilter, invoiceCustomizationOptions, temporaryCustomizationHash } from "../services/temporary-customization";
import { prisma } from "../utils/prisma";
import { hasGoogleEventArchive, searchGoogleEvents } from "../services/google-event-archive";
import { eventBotRoutes } from "./event-customization";

const LINK_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

export const botCustomizationRoutes = Router();

botCustomizationRoutes.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  const secret = process.env.CUSTOMIZATION_BOT_KEY;
  if (!secret || !process.env.CUSTOMIZATION_LINK_BASE_URL) {
    return res.status(503).json({ error: "Customization link generation is not configured." });
  }
  const bearer = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!bearer || !timingSafeEqual(Buffer.from(temporaryCustomizationHash(bearer), "hex"), Buffer.from(temporaryCustomizationHash(secret), "hex"))) {
    return res.status(401).json({ error: "Invalid access key." });
  }
  next();
});

botCustomizationRoutes.use(eventBotRoutes);

botCustomizationRoutes.get("/invoices", async (req, res, next) => {
  try {
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (search.length < 2 || search.length > 100) {
      return res.status(400).json({ error: "Enter 2–100 characters of the customer name or invoice number." });
    }
    const invoices = await searchGoogleEvents(search);
    if (!invoices) return res.status(503).json({ error: "Google Sheets is not configured for customer lookup." });
    res.json({ invoices: invoices.flatMap((invoice) => {
      const options = invoice.options.filter((id): id is CustomizationOption => Object.hasOwn(customizationOptions, id));
      return options.length ? [{
        customerName: invoice.customerName,
        invoiceNo: invoice.invoiceNo,
        quotationNo: invoice.quotationNo,
        options: options.map((id) => ({ id, label: customizationOptions[id].label }))
      }] : [];
    }) });
  } catch (error) { next(error); }
});

botCustomizationRoutes.post("/links", async (req, res, next) => {
  try {
    if (!hasGoogleEventArchive()) return res.status(503).json({ error: "Google Sheets is not configured for customer lookup." });
    const invoiceNo = typeof req.body?.invoiceNo === "string" ? req.body.invoiceNo.trim() : "";
    const options: unknown = req.body?.options;
    if (!invoiceNo || invoiceNo.length > 100 || !Array.isArray(options) || options.length === 0 ||
      options.length > Object.keys(customizationOptions).length || new Set(options).size !== options.length ||
      !options.every((value) => typeof value === "string" && Object.hasOwn(customizationOptions, value))) {
      return res.status(400).json({ error: "Select an invoice and one or more valid customization options." });
    }
    const selected = options as CustomizationOption[];
    const url = new URL("/customize/temporary", process.env.CUSTOMIZATION_LINK_BASE_URL);
    const token = `hc1_${randomBytes(24).toString("base64url")}`;
    url.hash = token;
    const expiresAt = await prisma.$transaction(async (tx) => {
      // Use the same invoice lock as final submission so rotation and completion are ordered.
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Invoice" WHERE "invoiceNo" = ${invoiceNo} FOR UPDATE`;
      if (!row) return null;
      const invoice = await tx.invoice.findFirst({ where: { id: row.id, ...customizationInvoiceFilter }, select: { metadata: true } });
      if (!invoice) return null;
      const eligible = invoiceCustomizationOptions(invoice.metadata);
      if (!selected.every((id) => eligible.includes(id))) return null;
      const ordered = eligible.filter((id) => selected.includes(id));
      const grant = { tokenHash: temporaryCustomizationHash(token), options: ordered, expiresAt: new Date(Date.now() + LINK_LIFETIME_MS) };
      await tx.temporaryCustomizationLink.upsert({
        where: { invoiceId: row.id }, create: { invoiceId: row.id, ...grant }, update: grant
      });
      return { expiresAt: grant.expiresAt, options: ordered };
    });
    if (!expiresAt) return res.status(409).json({ error: "This invoice or its selected customization options are no longer available." });
    res.status(201).json({ url: url.toString(), invoiceNo, ...expiresAt });
  } catch (error) { next(error); }
});

import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { archiveNumberlessEvent, listArchivedEvents } from "../services/google-event-archive";
import { checkEventArtwork, eventRecordId, lockEvent, readEventForm, type EventForm } from "../services/event-customization";
import { temporaryCustomizationHash } from "../services/temporary-customization";
import { parseMultipartRequest } from "../utils/multipart";
import { prisma } from "../utils/prisma";
import { isUniqueConflict } from "../utils/state-machine";

export const eventBotRoutes = Router();
export const eventCustomerRoutes = Router();
export const archivedInvoiceRoutes = Router();

const WEEK = 7 * 86_400_000;
const INVALID_LINK = "This link has expired or is no longer available. Please contact Hour Coffee.";

function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

eventBotRoutes.get("/events", async (req, res, next) => {
  try {
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (search.length < 2 || search.length > 100) return res.status(400).json({ error: "Enter 2–100 characters of the customer name or event ID." });
    const events = await listArchivedEvents(search);
    if (!events) return res.status(503).json({ error: "Google archive is not configured." });
    res.json({ events });
  } catch (error) { next(error); }
});

async function registerEvent(req: Request, res: Response, issueLink: boolean) {
  const body = req.body ?? {};
  const sourceFileId = typeof body.sourceFileId === "string" ? body.sourceFileId.trim() : "";
  const inquiryId = typeof body.inquiryId === "string" && body.inquiryId.trim() ? body.inquiryId.trim() : undefined;
  const form = readEventForm(body);
  if (!form || !/^[\w-]{10,200}$/.test(sourceFileId) ||
    (inquiryId && !/^inquiry_[a-f0-9]{32}$/.test(inquiryId)) ||
    (issueLink && (!form.options.length || body.bookingConfirmed !== true))) {
    return res.status(400).json({ error: "Provide a Drive invoice file ID and valid customer, dates and event details. Link generation also requires confirmed booking and design options." });
  }
  const id = eventRecordId(sourceFileId, inquiryId);
  const token = `hc2_${randomBytes(24).toString("base64url")}`;
  const url = new URL("/customize/temporary", process.env.CUSTOMIZATION_LINK_BASE_URL);
  url.hash = token;
  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockEvent(tx, `drive:${sourceFileId}`);
      await lockEvent(tx, id);
      const existing = await tx.eventCustomization.findFirst({ where: { OR: [{ id }, { sourceFileId }] } });
      if (existing && (existing.id !== id || existing.sourceFileId !== sourceFileId)) {
        fail(409, "This Drive invoice is already attached to a different event.");
      }
      if (existing && (!issueLink || existing.completedAt)) {
        if (issueLink) fail(409, "Customization was already submitted for this event.");
        return { id, status: existing.completedAt ? "COMPLETED" : existing.tokenHash ? "BOOKED" : "INVOICED" };
      }
      if (inquiryId) {
        const inquiry = await tx.quotation.findUnique({ where: { quotationNo: inquiryId }, include: { customer: { select: { name: true } } } });
        if (!inquiry || inquiry.voidedAt || inquiry.customer.name.trim().toLowerCase() !== form.customerName.toLowerCase()) {
          fail(409, "The online inquiry does not match this customer.");
        }
      }
      if (issueLink) {
        const dates = form.dates.map(({ serviceDate }) => new Date(`${serviceDate}T00:00:00Z`));
        if (await tx.lockedDate.findFirst({ where: { date: { in: dates } } })) fail(409, "An event date is already locked.");
      }
      await archiveNumberlessEvent({
        ...form, id, sourceFileId, stage: issueLink ? "BOOKED" : "INVOICED",
        amount: typeof body.amount === "number" && Number.isFinite(body.amount) && body.amount >= 0 ? body.amount : undefined
      });
      if (inquiryId) {
        await tx.quotation.updateMany({ where: { quotationNo: inquiryId, status: "PENDING_APPROVAL" }, data: { status: "GENERATED_INVOICE" } });
      }
      if (!issueLink) {
        await tx.eventCustomization.create({ data: { id, sourceFileId, inquiryId, form } });
        return { id, status: "INVOICED" };
      }
      const expiresAt = new Date(Date.now() + WEEK);
      const grant = { tokenHash: temporaryCustomizationHash(token), expiresAt, form };
      await tx.eventCustomization.upsert({ where: { id }, create: { id, sourceFileId, inquiryId, ...grant }, update: grant });
      return { id, status: "BOOKED", url: url.toString(), expiresAt, options: form.options };
    }, { timeout: 120_000 });
    return res.status(201).json(result);
  } catch (error) {
    if (["sourceFileId", "inquiryId", "id"].some((column) => isUniqueConflict(error, column))) {
      return res.status(409).json({ error: "This event or source file is already registered." });
    }
    throw error;
  }
}

eventBotRoutes.post("/events", (req, res, next) => { void registerEvent(req, res, false).catch(next); });
eventBotRoutes.post("/event-links", (req, res, next) => { void registerEvent(req, res, true).catch(next); });

function requestToken(req: Request) {
  const token = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  return token && /^hc2_[A-Za-z0-9_-]{32}$/.test(token) ? temporaryCustomizationHash(token) : null;
}

eventCustomerRoutes.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
eventCustomerRoutes.get("/", async (req, res, next) => {
  try {
    const tokenHash = requestToken(req);
    const link = tokenHash && await prisma.eventCustomization.findUnique({ where: { tokenHash, expiresAt: { gt: new Date() } } });
    if (!link) return res.status(404).json({ error: INVALID_LINK });
    const form = link.form as unknown as EventForm;
    res.json({
      eventAddress: form.eventAddress, options: form.options, completed: Boolean(link.completedAt),
      quotation: { serviceDates: form.dates, customizationOptions: form.customizationOptions }
    });
  } catch (error) { next(error); }
});

eventCustomerRoutes.post("/", async (req, res, next) => {
  try {
    const tokenHash = requestToken(req);
    if (!tokenHash) return res.status(404).json({ error: INVALID_LINK });
    const link = await prisma.eventCustomization.findUnique({ where: { tokenHash, expiresAt: { gt: new Date() } } });
    if (!link) return res.status(404).json({ error: INVALID_LINK });
    if (link.completedAt) return res.json({ ok: true });
    const multipart = await parseMultipartRequest(req);
    let data;
    try { data = JSON.parse(multipart.fields.payload ?? "{}"); }
    catch { return res.status(400).json({ error: "Invalid event details." }); }
    const trim = (value: unknown) => typeof value === "string" ? value.trim() : "";
    const eventAddress = trim(data?.eventAddress);
    const dressCode = trim(data?.dressCode);
    const customDressCode = trim(data?.customDressCode);
    const environment = trim(data?.environment);
    const environmentNotes = trim(data?.environmentNotes);
    if (!Array.isArray(data?.acknowledgements) || data.acknowledgements.length !== 5 || data.acknowledgements.some((item: unknown) => item !== true) ||
      !eventAddress || eventAddress.length > 1500 || !["Full Black", "White Top", "Custom"].includes(dressCode) ||
      (dressCode === "Custom" && !customDressCode) || customDressCode.length > 300 || environmentNotes.length > 2000 ||
      !["Indoor", "Partially Shaded", "Outdoors Non-Shaded"].includes(environment)) {
      return res.status(400).json({ error: "Complete the event details and acknowledgements." });
    }
    const form = link.form as unknown as EventForm;
    if (!checkEventArtwork(form, multipart.files)) return res.status(400).json({ error: "Upload the required originals and final files for the selected designs only." });
    await prisma.$transaction(async (tx) => {
      await lockEvent(tx, link.id);
      const fresh = await tx.eventCustomization.findUnique({ where: { id: link.id, tokenHash, expiresAt: { gt: new Date() } } });
      if (!fresh) fail(404, INVALID_LINK);
      if (fresh.completedAt) return;
      const dates = form.dates.map(({ serviceDate }) => new Date(`${serviceDate}T00:00:00Z`));
      if (await tx.lockedDate.findFirst({ where: { date: { in: dates } } })) fail(409, "An event date is already locked.");
      await tx.lockedDate.createMany({
        data: dates.map((date) => ({ date, customerName: form.customerName, note: "Locked on customer customization submission." }))
      });
      const completedAt = new Date();
      await archiveNumberlessEvent({
        ...form, id: link.id, sourceFileId: link.sourceFileId, stage: "COMPLETED",
        setup: { eventAddress, dressCode, customDressCode, environment, environmentNotes, submittedAt: completedAt.toISOString() },
        files: multipart.files.map((file) => ({ ...file, slot: file.fieldName }))
      });
      await tx.eventCustomization.update({ where: { id: link.id }, data: { completedAt } });
      if (link.inquiryId) {
        await tx.quotation.updateMany({ where: { quotationNo: link.inquiryId, status: { in: ["PENDING_APPROVAL", "GENERATED_INVOICE"] } }, data: { status: "COMPLETED" } });
      }
    }, { timeout: 120_000 });
    res.json({ ok: true });
  } catch (error) {
    if (isUniqueConflict(error, "date")) return res.status(409).json({ error: "An event date is already locked." });
    next(error);
  }
});

archivedInvoiceRoutes.get("/", async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const expected = process.env.ADMIN_INVOICE_VIEW_KEY;
  const supplied = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!expected) return res.status(503).json({ error: "The invoice viewer access key has not been configured." });
  if (!supplied || !timingSafeEqual(Buffer.from(temporaryCustomizationHash(supplied), "hex"), Buffer.from(temporaryCustomizationHash(expected), "hex"))) {
    return res.status(401).json({ error: "Invalid invoice viewer access key." });
  }
  try {
    const records = await listArchivedEvents("", true);
    if (!records) return res.status(503).json({ error: "Google archive is not configured." });
    res.json({ invoices: records });
  } catch (error) { next(error); }
});

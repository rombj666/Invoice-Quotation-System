import { createHash } from "node:crypto";
import { customizationOptions, type CustomizationOption } from "@hour-coffee/shared";
import type { Prisma } from "@prisma/client";
import type { MultipartFile } from "../utils/multipart";

type Mode = "same" | "per-date";
export type EventForm = {
  customerName: string;
  eventAddress: string;
  dates: { id: string; serviceDate: string; startTime: string; endTime: string; cups: number }[];
  options: CustomizationOption[];
  customizationOptions: { cart: { mode: Mode }; sleeve: { mode: Mode }; sticker: { mode: Mode } };
};

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function readEventForm(body: Record<string, unknown>): EventForm | null {
  const customerName = typeof body.customerName === "string" ? body.customerName.trim() : "";
  const eventAddress = typeof body.eventAddress === "string" ? body.eventAddress.trim() : "";
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!customerName || customerName.length > 200 || !eventAddress || eventAddress.length > 1500 ||
    !Array.isArray(body.serviceDates) || !body.serviceDates.length || body.serviceDates.length > 30 ||
    !Array.isArray(body.options) || body.options.length > 6 || new Set(body.options).size !== body.options.length ||
    !body.options.every((id) => typeof id === "string" && Object.hasOwn(customizationOptions, id))) return null;
  const dates: EventForm["dates"] = [];
  for (const entry of body.serviceDates) {
    if (!entry || !validDate(entry.serviceDate) || !time.test(entry.startTime) || !time.test(entry.endTime) ||
      entry.endTime <= entry.startTime || dates.some((date) => date.serviceDate === entry.serviceDate)) return null;
    const { serviceDate, startTime, endTime } = entry;
    dates.push({ id: serviceDate, serviceDate, startTime, endTime, cups: 0 });
  }
  dates.sort((a, b) => a.serviceDate.localeCompare(b.serviceDate));
  const mode: Mode = body.designMode === "per-date" ? "per-date" : "same";
  return {
    customerName, eventAddress, dates, options: body.options as CustomizationOption[],
    customizationOptions: { cart: { mode }, sleeve: { mode }, sticker: { mode } }
  };
}

export function eventRecordId(sourceFileId: string, inquiryId?: string) {
  return inquiryId ?? `event_${createHash("sha256").update(sourceFileId).digest("hex").slice(0, 32)}`;
}

export async function lockEvent(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
}

export function checkEventArtwork(form: EventForm, files: MultipartFile[]) {
  const seen = new Set<string>();
  const allowed = new Set<string>();
  const grouped = new Map<string, RegExp>();
  for (const option of form.options) {
    const field = customizationOptions[option].field;
    if (option === "menu") { allowed.add(field); continue; }
    if (option === "latte") { allowed.add("latteArt:original"); allowed.add("latteArt:final"); continue; }
    const mode = form.customizationOptions[option === "foamBoard" ? "cart" : option].mode;
    const keys = mode === "per-date" ? form.dates.map((date) => date.serviceDate) : ["shared"];
    for (const key of keys) {
      if (option === "foamBoard") {
        allowed.add(`foamBoard:original:${key}`); allowed.add(`foamBoard:final:${key}`);
        continue;
      }
      const original = `${field}:${key}:0`;
      allowed.add(original);
      grouped.set(original, new RegExp(`^${field}:${key}:[1-9][0-9]*$`));
      if (option === "sticker") {
        allowed.add(`sticker:final:${key}:hot`); allowed.add(`sticker:final:${key}:cold`);
      } else allowed.add(`${field}:final:${key}`);
    }
  }
  for (const file of files) {
    if (!file.buffer.length || seen.has(file.fieldName) ||
      !["image/png", "image/jpeg", "image/webp", "application/pdf"].includes(file.mimeType) ||
      (file.mimeType === "application/pdf" && file.fieldName !== "customMenu") ||
      (!allowed.has(file.fieldName) && ![...grouped.values()].some((pattern) => pattern.test(file.fieldName)))) return false;
    seen.add(file.fieldName);
  }
  return [...allowed].every((field) => seen.has(field));
}

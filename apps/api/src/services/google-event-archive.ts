import { createHash } from "node:crypto";
import type { Invoice } from "@prisma/client";
import { JWT, OAuth2Client } from "google-auth-library";
import { customizationOptions, type CustomizationOption } from "@hour-coffee/shared";
import type { MultipartFile } from "../utils/multipart";
import { invoiceCustomizationOptions } from "./temporary-customization";

const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const HEADERS = [
  "Record ID", "Customer", "Quotation No", "Invoice No", "Event dates and times",
  "Event address", "Dress code", "Environment", "Setup notes", "Design options",
  "Payment status", "Customization status", "Drive folder", "Invoice PDF",
  "Payment receipt", "Submitted at", "Invoice amount (RM)"
] as const;

type ArchiveFile = Pick<MultipartFile, "buffer" | "mimeType" | "fileName"> & { slot: string };
type ArchiveInput = {
  invoice: Invoice;
  files?: ArchiveFile[];
  setup?: {
    eventAddress: string; dressCode: string; customDressCode: string; environment: string;
    environmentNotes: string; submittedAt: string; designOptions?: CustomizationOption[];
  };
};
type DriveFile = { id: string; webViewLink?: string };
type Value = string | number;

class ArchiveError extends Error {
  readonly statusCode = 502;
  constructor(message = "Google Drive or Sheets is unavailable. Please try again.") { super(message); }
}

function config() {
  const { GOOGLE_DRIVE_FOLDER_ID: folderId, GOOGLE_SHEETS_SPREADSHEET_ID: sheetId, GOOGLE_SHEETS_TAB: tab,
    GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount, GOOGLE_OAUTH_CLIENT_ID: clientId,
    GOOGLE_OAUTH_CLIENT_SECRET: clientSecret, GOOGLE_OAUTH_REFRESH_TOKEN: refreshToken } = process.env;
  if (!folderId && !sheetId && !serviceAccount && !clientId && !clientSecret && !refreshToken) return null;
  if (!folderId || !sheetId || !/^[\w-]+$/.test(folderId) || !/^[\w-]+$/.test(sheetId) ||
    (!serviceAccount && (!clientId || !clientSecret || !refreshToken))) {
    throw new ArchiveError("Google Drive and Sheets settings are incomplete.");
  }
  return { folderId, sheetId, tab: tab || "Events", serviceAccount, clientId, clientSecret, refreshToken };
}

type ArchiveConfig = NonNullable<ReturnType<typeof config>>;

export function hasGoogleEventArchive() { return config() !== null; }

async function client(settings: ArchiveConfig) {
  try {
    if (settings.serviceAccount) {
      const credentials = JSON.parse(settings.serviceAccount);
      return new JWT({
        email: credentials.client_email, key: credentials.private_key,
        scopes: ["https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/spreadsheets"]
      });
    }
    const auth = new OAuth2Client(settings.clientId, settings.clientSecret);
    auth.setCredentials({ refresh_token: settings.refreshToken });
    return auth;
  } catch {
    throw new ArchiveError("The Google authorization settings are invalid.");
  }
}

async function googleRequest(settings: ArchiveConfig) {
  const auth = await client(settings);
  let accessToken: string;
  try {
    const result = await auth.getAccessToken();
    if (!result.token) throw new Error("Missing access token");
    accessToken = result.token;
  } catch {
    throw new ArchiveError("Unable to authorize Google Drive and Sheets.");
  }
  return async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${accessToken}`);
    try {
      const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(30_000), redirect: "error" });
      if (!response.ok) {
        console.error("Google archive request failed", new URL(url).hostname, init.method ?? "GET", response.status);
        throw new ArchiveError();
      }
      return response;
    } catch {
      throw new ArchiveError();
    }
  };
}

type GoogleRequest = Awaited<ReturnType<typeof googleRequest>>;

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function sheetRange(settings: ArchiveConfig, range: string) {
  return `${SHEETS}/${settings.sheetId}/values/${encodeURIComponent(`'${settings.tab.replaceAll("'", "''")}'!${range}`)}`;
}

async function readSheet(request: GoogleRequest, settings: ArchiveConfig) {
  const response = await request(sheetRange(settings, "A:Q"));
  const { values = [] } = await response.json() as { values?: string[][] };
  if (values.length && !HEADERS.every((name, index) => values[0][index] === name)) {
    throw new ArchiveError("The Events sheet columns do not match the archive configuration.");
  }
  return values;
}

async function writeSheetRow(request: GoogleRequest, settings: ArchiveConfig, row: Value[]) {
  const rows = await readSheet(request, settings);
  const headers = { "Content-Type": "application/json" };
  if (!rows.length) {
    await request(`${sheetRange(settings, "A1:Q1")}?valueInputOption=RAW`, {
      method: "PUT", headers, body: JSON.stringify({ values: [HEADERS] })
    });
  }
  const index = rows.findIndex((existing, position) => position > 0 && existing[0] === row[0]);
  const target = index < 0
    ? `${sheetRange(settings, "A:Q")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`
    : `${sheetRange(settings, `A${index + 1}:Q${index + 1}`)}?valueInputOption=RAW`;
  const previous = rows[index];
  // Preserve previously stored PDF and receipt pointers when this action uploads artwork only.
  row[13] ||= previous?.[13] ?? "";
  row[14] ||= previous?.[14] ?? "";
  row[8] ||= previous?.[8] ?? "";
  if (row[16] === "") row[16] = previous?.[16] ?? "";
  await request(target, {
    method: index < 0 ? "POST" : "PUT", headers, body: JSON.stringify({ values: [row] })
  });
}

async function findDriveFile(request: GoogleRequest, parentId: string, key: string) {
  const query = new URLSearchParams({
    q: `'${parentId}' in parents and trashed = false and appProperties has { key='archiveKey' and value='${key}' }`,
    fields: "files(id,webViewLink)", pageSize: "1", supportsAllDrives: "true", includeItemsFromAllDrives: "true"
  });
  return (await (await request(`${DRIVE}/files?${query}`)).json() as { files: DriveFile[] }).files[0];
}

async function archiveFolder(request: GoogleRequest, parentId: string, recordId: string, name: string) {
  const key = hash(recordId);
  const existing = await findDriveFile(request, parentId, key);
  if (existing) return existing;
  const response = await request(`${DRIVE}/files?supportsAllDrives=true&fields=id,webViewLink`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name, mimeType: "application/vnd.google-apps.folder",
      parents: [parentId], appProperties: { archiveKey: key }
    })
  });
  return await response.json() as DriveFile;
}

async function uploadFile(request: GoogleRequest, parentId: string, file: ArchiveFile) {
  const key = hash(`${file.slot}:${hash(file.buffer)}`);
  const alreadyUploaded = await findDriveFile(request, parentId, key);
  if (alreadyUploaded) return alreadyUploaded;
  const response = await request(`${UPLOAD}?uploadType=resumable&supportsAllDrives=true&fields=id,webViewLink`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Upload-Content-Type": file.mimeType,
      "X-Upload-Content-Length": String(file.buffer.byteLength)
    },
    body: JSON.stringify({
      name: `${file.slot.replace(/[^a-z0-9.-]/gi, "-")}-${file.fileName.replace(/[\\/\x00-\x1f]/g, "_")}`.slice(0, 200),
      parents: [parentId], appProperties: { archiveKey: key }
    })
  });
  const session = response.headers.get("Location");
  if (!session || new URL(session).origin !== new URL(UPLOAD).origin) throw new ArchiveError();
  const uploaded = await request(session, {
    method: "PUT", headers: { "Content-Type": file.mimeType, "Content-Length": String(file.buffer.byteLength) },
    body: new Uint8Array(file.buffer)
  });
  return await uploaded.json() as DriveFile;
}

export async function archiveGoogleEvent(input: ArchiveInput) {
  const settings = config();
  if (!settings) return;
  const request = await googleRequest(settings);
  const folder = await archiveFolder(request, settings.folderId, input.invoice.quotationId, `Invoice ${input.invoice.invoiceNo}`);
  const uploaded = new Map<string, string>();
  for (const file of input.files ?? []) {
    const saved = await uploadFile(request, folder.id, file);
    uploaded.set(file.slot, saved.webViewLink || `https://drive.google.com/open?id=${saved.id}`);
  }
  const invoice = input.invoice;
  const metadata = (invoice.metadata ?? {}) as {
    quotation?: {
      quotationNo?: string; customer?: { name?: string }; location?: string;
      serviceDates?: { serviceDate: string; startTime?: string; endTime?: string }[];
    };
    customizationSubmission?: ArchiveInput["setup"];
    dressCode?: string; customDressCode?: string; environment?: string; environmentNotes?: string;
  };
  const quote = metadata.quotation;
  const setup = input.setup ?? metadata.customizationSubmission;
  const paid = ["RECEIPT_UPLOADED", "VERIFIED"].includes(invoice.paymentStatus);
  const stage = invoice.status === "CANCELLED" || invoice.voidedAt ? "CANCELLED"
    : setup?.submittedAt ? "COMPLETED" : paid ? "READY" : "AWAITING_PAYMENT";
  const dress = setup?.dressCode ?? metadata.dressCode ?? "";
  const dates = quote?.serviceDates?.map(({ serviceDate, startTime, endTime }) =>
    [serviceDate, [startTime, endTime].filter(Boolean).join("–")].filter(Boolean).join(" ")
  ).join("\n") ?? "";
  const options = invoiceCustomizationOptions(invoice.metadata);
  const selected = setup?.designOptions ?? (input.setup
    ? options.filter((id) => input.files?.some(({ slot }) => slot.split(":")[0] === customizationOptions[id].field))
    : options);
  await writeSheetRow(request, settings, [
    invoice.quotationId, quote?.customer?.name ?? "", quote?.quotationNo ?? "", invoice.invoiceNo, dates,
    setup?.eventAddress ?? invoice.eventAddress ?? quote?.location ?? "",
    dress === "Custom" ? setup?.customDressCode ?? metadata.customDressCode ?? dress : dress,
    setup?.environment ?? metadata.environment ?? "", setup?.environmentNotes ?? metadata.environmentNotes ?? "",
    selected.join(","), invoice.paymentStatus, stage,
    folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`,
    uploaded.get("invoice-pdf") ?? "", uploaded.get("payment-receipt") ?? "",
    setup?.submittedAt ?? "", Number(invoice.finalTotalAmount)
  ]);
}

export async function searchGoogleEvents(query: string) {
  const settings = config();
  if (!settings) return null;
  const rows = await readSheet(await googleRequest(settings), settings);
  const term = query.toLowerCase();
  return rows.slice(1).reverse().filter((row) => row[11] === "READY" &&
    [row[1], row[2], row[3]].some((value) => String(value ?? "").toLowerCase().includes(term))
  ).slice(0, 25).map((row) => ({
    customerName: row[1], quotationNo: row[2], invoiceNo: row[3],
    options: String(row[9] ?? "").split(",")
  }));
}

type EventArchive = {
  id: string;
  customerName: string;
  eventAddress: string;
  dates: { serviceDate: string; startTime: string; endTime: string }[];
  options: CustomizationOption[];
  stage: "INQUIRY" | "INVOICED" | "BOOKED" | "COMPLETED";
  sourceFileId?: string;
  contact?: { phone: string; email: string };
  notes?: string;
  amount?: number;
  setup?: ArchiveInput["setup"];
  files?: ArchiveFile[];
};

export async function archiveNumberlessEvent(event: EventArchive) {
  const settings = config();
  if (!settings) throw Object.assign(new Error("Google archive is not configured."), { statusCode: 503 });
  const request = await googleRequest(settings);
  let source: (DriveFile & { trashed?: boolean; mimeType?: string }) | undefined;
  if (event.sourceFileId) {
    const params = new URLSearchParams({ supportsAllDrives: "true", fields: "id,mimeType,trashed,webViewLink" });
    source = await (await request(`${DRIVE}/files/${encodeURIComponent(event.sourceFileId)}?${params}`)).json() as typeof source;
    if (!source || source.trashed || source.mimeType !== "application/pdf") {
      throw Object.assign(new Error("The source must be an accessible invoice PDF in Google Drive."), { statusCode: 400 });
    }
  }
  const folder = await archiveFolder(request, settings.folderId, event.id, `Event - ${event.customerName}`);
  for (const file of event.files ?? []) await uploadFile(request, folder.id, file);
  const setup = event.setup;
  const notes = [event.notes, setup?.environmentNotes, event.contact ? `Phone: ${event.contact.phone}\nEmail: ${event.contact.email}` : ""].filter(Boolean).join("\n");
  await writeSheetRow(request, settings, [
    event.id, event.customerName, "", "",
    event.dates.map((date) => `${date.serviceDate} ${date.startTime}–${date.endTime}`).join("\n"),
    setup?.eventAddress ?? event.eventAddress,
    setup?.dressCode === "Custom" ? setup.customDressCode : setup?.dressCode ?? "",
    setup?.environment ?? "", notes, event.options.join(","), "", event.stage,
    folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`,
    source ? source.webViewLink || `https://drive.google.com/open?id=${source.id}` : "",
    "", setup?.submittedAt ?? "", event.amount ?? ""
  ]);
}

export async function listArchivedEvents(query: string, invoicesOnly = false) {
  const settings = config();
  if (!settings) return null;
  const rows = await readSheet(await googleRequest(settings), settings);
  const term = query.trim().toLowerCase();
  return rows.slice(1).reverse().filter((row) => {
    const known = invoicesOnly ? Boolean(row[13]) : /^(inquiry_|event_)/.test(row[0] ?? "");
    return known && (!term || [row[0], row[1]].some((value) => String(value ?? "").toLowerCase().includes(term)));
  }).slice(0, 100).map((row) => ({
    id: row[0], customerName: row[1], eventDates: row[4] ?? "", eventAddress: row[5] ?? "",
    options: String(row[9] ?? "").split(",").filter(Boolean),
    status: row[11], folderUrl: row[12] ?? "", invoiceUrl: row[13] ?? "", submittedAt: row[15] ?? "",
    ...(invoicesOnly ? {} : { notes: row[8] ?? "", amount: row[16] ?? "" })
  }));
}

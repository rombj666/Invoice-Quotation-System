import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { JWT } from "google-auth-library";
import { app } from "../src/server";
import { temporaryCustomizationHash } from "../src/services/temporary-customization";

test("website inquiry and Drive booking reach customer submission without issuing an invoice number", async (t) => {
  for (const [name, value] of Object.entries({
    CUSTOMIZATION_BOT_KEY: "bot-test-only",
    CUSTOMIZATION_LINK_BASE_URL: "https://frontend.example",
    GOOGLE_DRIVE_FOLDER_ID: "folder-id",
    GOOGLE_SHEETS_SPREADSHEET_ID: "sheet-id",
    GOOGLE_SHEETS_TAB: "Events",
    GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"test@example.test","private_key":"mocked"}'
  })) {
    const old = process.env[name];
    process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  t.mock.method(JWT.prototype, "getAccessToken", async () => ({ token: "test-token" }));
  const rows: string[][] = [];
  const actualFetch = globalThis.fetch;
  const archived = new Map<string, string>();
  const uploads = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "127.0.0.1") return actualFetch(input, init);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    if (url.hostname === "sheets.googleapis.com") {
      if (method === "GET") return Response.json({ values: rows });
      const row = body.values[0].map(String);
      if (method === "POST") rows.push(row);
      else rows[Number(path.match(/A(\d+):Q\d+$/)?.[1]) - 1] = row;
      return Response.json({});
    }
    assert.equal(url.hostname, "www.googleapis.com");
    if (path === "/drive/v3/files/confirmed-pdf" || path === "/drive/v3/files/offline-document") {
      const id = path.split("/").at(-1)!;
      return Response.json({ id, mimeType: "application/pdf", webViewLink: `https://drive.google.com/open?id=${id}` });
    }
    if (method === "GET") {
      const key = url.searchParams.get("q")?.match(/value='([^']+)'/)?.[1] ?? "";
      return Response.json({ files: archived.has(key) ? [{ id: archived.get(key) }] : [] });
    }
    const id = `file-${archived.size}`;
    if (url.searchParams.get("uploadType") === "resumable") {
      uploads.set(id, body.appProperties.archiveKey);
      return new Response(null, { headers: { Location: `https://www.googleapis.com/upload/${id}` } });
    }
    archived.set(method === "PUT" ? uploads.get(path.split("/").at(-1)!)! : body.appProperties.archiveKey, id);
    return Response.json({ id });
  });
  const quotationRows = new Map<string, any>();
  const events = new Map<string, any>();
  const locks: Date[] = [];
  const tx = {
    quotationPackage: { findMany: async () => [] },
    quotationTrackingSession: { upsert: async () => ({ id: "track" }), updateMany: async () => ({ count: 1 }) },
    customer: { findMany: async () => [], create: async ({ data }: any) => ({ ...data, id: "customer" }) },
    quotation: {
      findUnique: async ({ where }: any) => [...quotationRows.values()].find((item) =>
        where.submissionToken ? where.submissionToken === item.submissionToken : where.quotationNo === item.quotationNo
      ),
      create: async ({ data }: any) => {
        const result = { ...data, customer: { name: "Example Customer" }, id: "quote-row" };
        quotationRows.set(data.quotationNo, result);
        return result;
      },
      updateMany: async ({ where, data }: any) => Object.assign(quotationRows.get(where.quotationNo), data)
    },
    lockedDate: {
      findFirst: async ({ where }: any) => locks.find((date) => where.date.in.some((item: Date) => +item === +date)),
      createMany: async ({ data }: any) => locks.push(...data.map((item: { date: Date }) => item.date))
    },
    eventCustomization: {
      findFirst: async ({ where }: any) => [...events.values()].find((row) => row.id === where.OR[0].id || row.sourceFileId === where.OR[1].sourceFileId),
      findUnique: async ({ where }: any) => [...events.values()].find((row) =>
        row.tokenHash === where.tokenHash && row.expiresAt > where.expiresAt.gt && (!where.id || where.id === row.id)
      ),
      create: async ({ data }: any) => events.set(data.id, data),
      upsert: async ({ where, create, update }: any) => events.set(where.id, { ...(events.get(where.id) ?? create), ...update }),
      update: async ({ where, data }: any) => Object.assign(events.get(where.id), data)
    },
    $executeRaw: async () => 1
  };
  const runtime = globalThis as typeof globalThis & { prisma?: unknown };
  const old = runtime.prisma;
  runtime.prisma = { ...tx, $transaction: (action: (db: typeof tx) => unknown) => action(tx) };
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    runtime.prisma = old;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bot = "/api/admin/customization-links";
  function request(path: string, auth?: string, data?: object | FormData) {
    return fetch(base + path, {
      method: data ? "POST" : "GET",
      headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(data && !(data instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
      body: data instanceof FormData ? data : data ? JSON.stringify(data) : undefined
    });
  }
  assert.equal((await request("/api/quotations/next-number")).status, 410);
  assert.equal((await request("/api/invoices/next-number")).status, 410);
  assert.equal((await request("/api/admin/quotations/Q00001/generate-invoice", undefined, {})).status, 410);

  const date = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  const token = "99999999-9999-4999-8999-999999999999";
  const inquiry = {
    quotationNo: "Q00001", invoiceNo: "A00001", submissionToken: token,
    customer: { name: "Example Customer", phone: "0123456789", email: "example@example.test" }, location: "Example Venue",
    quotationTracking: { visitorId: token, sessionId: token },
    selectedDates: [date], totalCups: 100, serviceDuration: "HALF_DAY", packageCode: "CONFERENCE"
  };
  const created = await request("/api/quotations", undefined, inquiry);
  const createdBody = await created.json();
  assert.equal(created.status, 201, JSON.stringify(createdBody));
  assert.deepEqual(Object.keys(createdBody), ["requestId"]);
  const { requestId } = createdBody;
  assert.match(requestId, /^inquiry_[a-f0-9]{32}$/);
  assert.equal((await (await request("/api/quotations", undefined, inquiry)).json()).requestId, requestId);
  assert.equal(quotationRows.size, 1);
  assert.deepEqual(rows[1].slice(2, 4), ["", ""]);
  assert.equal(rows[1][11], "INQUIRY");

  const booking = {
    sourceFileId: "confirmed-pdf", inquiryId: requestId, customerName: "Example Customer", eventAddress: "Example Venue",
    serviceDates: [{ serviceDate: date, startTime: "09:00", endTime: "13:00" }], options: ["menu"]
  };
  assert.equal((await request(bot + "/event-links", "bot-test-only", booking)).status, 400);
  assert.equal((await request(bot + "/events", "bot-test-only", booking)).status, 201);
  assert.equal(rows[1][11], "INVOICED");
  const invoiceList = await request("/api/admin/archived-invoices");
  assert.equal(invoiceList.status, 200);
  assert.deepEqual(await invoiceList.json(), { invoices: [{
    id: requestId, customerName: "Example Customer", eventDates: `${date} 09:00–13:00`,
    eventAddress: "Example Venue", status: "INVOICED", invoiceUrl: "https://drive.google.com/open?id=confirmed-pdf"
  }] });
  assert.equal((await request("/api/admin/archived-invoices", undefined, {})).status, 410);

  const issue = () => request(bot + "/event-links", "bot-test-only", { ...booking, bookingConfirmed: true });
  const first = await issue();
  assert.equal(first.status, 201);
  const oldToken = new URL((await first.json()).url).hash.slice(1);
  const second = await issue();
  assert.equal(second.status, 201);
  const issued = await second.json();
  const customerToken = new URL(issued.url).hash.slice(1);
  assert.ok(Math.abs(Date.parse(issued.expiresAt) - Date.now() - 7 * 86_400_000) < 4000);
  assert.equal(events.get(requestId).tokenHash, temporaryCustomizationHash(customerToken));
  assert.equal((await request("/api/event-customization", oldToken)).status, 404);
  assert.deepEqual((await (await request("/api/event-customization", customerToken)).json()).options, ["menu"]);

  const payload = new FormData();
  payload.append("payload", JSON.stringify({ eventAddress: "Confirmed Venue", dressCode: "Full Black", environment: "Indoor", acknowledgements: [true, true, true, true, true] }));
  assert.equal((await request("/api/event-customization", customerToken, payload)).status, 400);
  payload.append("customMenu", new Blob(["test"], { type: "application/pdf" }), "sample.pdf");
  assert.equal((await request("/api/event-customization", customerToken, payload)).status, 200);
  assert.equal((await request("/api/event-customization", customerToken, payload)).status, 200);
  assert.equal(locks.length, 1);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][11], "COMPLETED");
  assert.equal(rows[1][5], "Confirmed Venue");
  assert.equal(quotationRows.get(requestId).status, "COMPLETED");
  assert.equal((await issue()).status, 409);

  const offlineDate = new Date(Date.now() + 61 * 86_400_000).toISOString().slice(0, 10);
  const offline = await request(bot + "/event-links", "bot-test-only", {
    ...booking, inquiryId: undefined, sourceFileId: "offline-document", customerName: "Offline Customer",
    serviceDates: [{ serviceDate: offlineDate, startTime: "09:00", endTime: "13:00" }], bookingConfirmed: true
  });
  assert.equal(offline.status, 201);
  const offlineEvent = await offline.json();
  assert.match(offlineEvent.id, /^event_[a-f0-9]{32}$/);
  assert.equal(quotationRows.size, 1, "an offline booking does not create a website quotation");
  assert.deepEqual(rows[2].slice(2, 4), ["", ""]);
  assert.equal(rows[2][11], "BOOKED");
});

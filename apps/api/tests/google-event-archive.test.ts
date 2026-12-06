import assert from "node:assert/strict";
import test from "node:test";
import type { Invoice } from "@prisma/client";
import { JWT } from "google-auth-library";
import { archiveGoogleEvent, searchGoogleEvents } from "../src/services/google-event-archive";

test("Google archive indexes paid invoices and retries partial submissions without duplicate files or rows", async (t) => {
  for (const [name, value] of Object.entries({
    GOOGLE_DRIVE_FOLDER_ID: "drive-folder",
    GOOGLE_SHEETS_SPREADSHEET_ID: "event-sheet",
    GOOGLE_SHEETS_TAB: "Events",
    GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"test@example.test","private_key":"mocked"}'
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.method(JWT.prototype, "getAccessToken", async () => ({ token: "archive-test-token" }));
  const drive = new Map<string, { id: string; webViewLink: string }>();
  const rows: string[][] = [];
  const sessions = new Map<string, string>();
  let failSheetWrite = false;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer archive-test-token");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.hostname === "sheets.googleapis.com") {
      const range = decodeURIComponent(url.pathname);
      if (method === "GET") return Response.json({ values: rows });
      if (failSheetWrite && !range.endsWith("A1:Q1")) return new Response(null, { status: 503 });
      assert.equal(url.searchParams.get("valueInputOption"), "RAW");
      const row = body.values[0].map(String);
      if (method === "POST") rows.push(row);
      else rows[Number(range.match(/A(\d+):Q\d+$/)?.[1]) - 1] = row;
      return Response.json({});
    }
    assert.equal(url.hostname, "www.googleapis.com");
    if (method === "GET") {
      const key = url.searchParams.get("q")?.match(/value='([^']+)'/)?.[1];
      return Response.json({ files: key && drive.has(key) ? [drive.get(key)] : [] });
    }
    if (method === "POST" && url.searchParams.get("uploadType") === "resumable") {
      const id = `upload-${sessions.size}`;
      sessions.set(id, body.appProperties.archiveKey);
      return new Response(null, { headers: { Location: `https://www.googleapis.com/upload/${id}` } });
    }
    const id = `drive-${drive.size}`;
    const item = { id, webViewLink: `https://drive.google.com/open?id=${id}` };
    const key = method === "PUT" ? sessions.get(url.pathname.split("/").at(-1)!) : body.appProperties.archiveKey;
    assert.ok(key);
    drive.set(key, item);
    return Response.json(item);
  });

  const invoice = {
    id: "invoice-id", invoiceNo: "A00001", quotationId: "quote-id", status: "SUBMITTED", paymentStatus: "UNPAID",
    finalTotalAmount: 240, eventAddress: "Example venue",
    metadata: { quotation: { quotationNo: "Q00001", customer: { name: "=example" }, hasCupSleeves: true,
      serviceDates: [{ serviceDate: "2027-01-01", startTime: "10:00", endTime: "13:00" }] } }
  } as unknown as Invoice;
  const pdf = { slot: "invoice-pdf", buffer: Buffer.from("pdf"), fileName: "invoice.pdf", mimeType: "application/pdf" };
  await archiveGoogleEvent({ invoice, files: [pdf] });
  assert.equal(rows.length, 2);
  assert.equal(rows[1][1], "=example");
  assert.deepEqual(await searchGoogleEvents("Q00001"), []);

  const paid = { ...invoice, paymentStatus: "RECEIPT_UPLOADED" } as Invoice;
  await archiveGoogleEvent({ invoice: paid, files: [{ ...pdf, slot: "payment-receipt" }] });
  assert.deepEqual(await searchGoogleEvents("Q00001"), [
    { customerName: "=example", invoiceNo: "A00001", quotationNo: "Q00001", options: ["sleeve"] }
  ]);
  const submitted = {
    invoice: paid,
    files: [{ slot: "sleeve:shared:0", buffer: Buffer.from("image"), fileName: "design.png", mimeType: "image/png" }],
    setup: { eventAddress: "Confirmed venue", dressCode: "Custom", customDressCode: "Blue", environment: "Indoor", environmentNotes: "Setup note", submittedAt: "2026-12-06T08:00:00Z" }
  };
  failSheetWrite = true;
  await assert.rejects(() => archiveGoogleEvent(submitted));
  assert.equal(rows[1][11], "READY");
  assert.equal(drive.size, 4);
  failSheetWrite = false;
  await archiveGoogleEvent(submitted);
  assert.equal(drive.size, 4);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][11], "COMPLETED");
  assert.deepEqual(rows[1].slice(4, 10), ["2027-01-01 10:00–13:00", "Confirmed venue", "Blue", "Indoor", "Setup note", "sleeve"]);
  assert.match(rows[1][13], /drive\.google/);
  assert.match(rows[1][14], /drive\.google/);
  assert.deepEqual(await searchGoogleEvents("A00001"), []);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { app } from "../src/server";
import { temporaryCustomizationHash } from "../src/services/temporary-customization";
import { JWT } from "google-auth-library";

test("temporary customization links require authorization, expire, and rotate on the same invoice", async (t) => {
  const env = { key: process.env.CUSTOMIZATION_BOT_KEY, origin: process.env.CUSTOMIZATION_LINK_BASE_URL };
  process.env.CUSTOMIZATION_BOT_KEY = "test-only-key";
  process.env.CUSTOMIZATION_LINK_BASE_URL = "https://quotes.example.test";
  for (const [name, value] of Object.entries({
    GOOGLE_DRIVE_FOLDER_ID: "drive-folder",
    GOOGLE_SHEETS_SPREADSHEET_ID: "event-sheet",
    GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"test@example.test","private_key":"mocked"}'
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.method(JWT.prototype, "getAccessToken", async () => ({ token: "test-token" }));
  const actualFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string, init?: RequestInit) => {
    if (!input.startsWith("https://sheets.googleapis.com/")) return actualFetch(input, init);
    return Promise.resolve(Response.json({ values: [
      ["Record ID", "Customer", "Quotation No", "Invoice No", "Event dates and times", "Event address",
        "Dress code", "Environment", "Setup notes", "Design options", "Payment status", "Customization status",
        "Drive folder", "Invoice PDF", "Payment receipt", "Submitted at", "Invoice amount (RM)"],
      ["quote-id", "Example customer", "Q00001", "A00001", "", "", "", "", "", "sleeve,sticker", "VERIFIED", "READY"]
    ] }));
  });
  const invoice = {
    id: "invoice-id",
    invoiceNo: "A00001",
    customer: { name: "Example customer" },
    quotation: { quotationNo: "Q00001" },
    metadata: {
      internalNote: "private",
      eventAddress: "Example venue",
      quotation: { hasCupStickers: true, hasCupSleeves: true, serviceDates: [{ serviceDate: "2027-01-01" }] }
    }
  };
  type Record = { invoiceId: string; tokenHash: string; expiresAt: Date; options: string[] };
  const grants = new Map<string, Record>();
  const queries = {
    invoice: { findMany: async () => [invoice], findFirst: async () => invoice },
    $queryRaw: async () => [{ id: invoice.id }],
    temporaryCustomizationLink: {
      upsert: async ({ create }: { create: Record }) => { grants.set(create.invoiceId, create); },
      findUnique: async ({ where }: { where: { tokenHash: string; expiresAt: { gt: Date } } }) => {
        const grant = grants.get(invoice.id);
        if (grant?.tokenHash !== where.tokenHash || grant.expiresAt <= where.expiresAt.gt) return null;
        return { ...grant, invoice };
      }
    }
  };
  const runtime = globalThis as typeof globalThis & { prisma?: unknown };
  const original = runtime.prisma;
  runtime.prisma = { ...queries, $transaction: (action: (tx: typeof queries) => unknown) => action(queries) };
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    runtime.prisma = original;
    if (env.key === undefined) delete process.env.CUSTOMIZATION_BOT_KEY;
    else process.env.CUSTOMIZATION_BOT_KEY = env.key;
    if (env.origin === undefined) delete process.env.CUSTOMIZATION_LINK_BASE_URL;
    else process.env.CUSTOMIZATION_LINK_BASE_URL = env.origin;
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const admin = `${base}/api/admin/customization-links`;
  const auth = { Authorization: "Bearer test-only-key" };
  assert.equal((await fetch(`${admin}/invoices?q=Example`)).status, 401);
  const search = await fetch(`${admin}/invoices?q=Example`, { headers: auth });
  const results = await search.json();
  assert.deepEqual(results.invoices[0].options.map(({ id }: { id: string }) => id), ["sleeve", "sticker"]);
  assert.equal(JSON.stringify(results).includes("private"), false);

  const generate = (options: string[]) => fetch(`${admin}/links`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ invoiceNo: invoice.invoiceNo, options })
  });
  const open = (token: string, method = "GET") => fetch(`${base}/api/invoices/customization/temporary`, {
    method, headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal((await generate(["cart"])).status, 409);
  const first = await generate(["sticker"]);
  assert.equal(first.status, 201);
  const grant = await first.json();
  const token = new URL(grant.url).hash.slice(1);
  assert.match(token, /^hc1_[A-Za-z0-9_-]{32}$/);
  assert.ok(Math.abs(Date.parse(grant.expiresAt) - Date.now() - 7 * 86_400_000) < 5_000);
  assert.equal(grants.get(invoice.id)?.tokenHash, temporaryCustomizationHash(token));
  const form = await open(token);
  assert.equal(form.status, 200);
  assert.equal(form.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await form.json(), {
    eventAddress: "Example venue", options: ["sticker"], quotation: { serviceDates: [{ serviceDate: "2027-01-01" }] }
  });
  async function submitArtwork(field?: string) {
    const body = new FormData();
    body.append("payload", JSON.stringify({ acknowledgements: [true, true, true, true, true] }));
    if (field) body.append(field, new Blob(["example"]), "artwork.png");
    return fetch(`${base}/api/invoices/customization/temporary`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body
    });
  }
  assert.match((await (await submitArtwork("sleeve:shared:0")).json()).error, /not included/);
  assert.match((await (await submitArtwork()).json()).error, /every selected design/);

  const second = await generate(["sleeve"]);
  assert.equal(second.status, 201);
  const rotated = new URL((await second.json()).url).hash.slice(1);
  assert.notEqual(rotated, token);
  assert.equal(grants.size, 1);
  assert.equal((await open(token)).status, 404);
  assert.deepEqual((await (await open(rotated)).json()).options, ["sleeve"]);
  grants.get(invoice.id)!.expiresAt = new Date(Date.now() - 1);
  assert.equal((await open(rotated)).status, 404);
  assert.equal((await open(rotated, "POST")).status, 404);
});

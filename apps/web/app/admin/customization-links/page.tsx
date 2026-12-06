"use client";

import { useRef, useState, type FormEvent } from "react";
import type { CustomizationOption } from "@hour-coffee/shared";
import { Button } from "../../../components/common/Button";
import { Card } from "../../../components/common/Card";
import { apiBaseUrl } from "../../../lib/api-client";

type InvoiceChoice = {
  customerName: string;
  invoiceNo: string;
  quotationNo: string;
  options: { id: CustomizationOption; label: string }[];
};
type GeneratedLink = { url: string; expiresAt: string };

export default function CustomizationLinksPage() {
  const [accessKey, setAccessKey] = useState("");
  const [query, setQuery] = useState("");
  const [invoices, setInvoices] = useState<InvoiceChoice[]>([]);
  const [invoiceNo, setInvoiceNo] = useState("");
  const [options, setOptions] = useState<CustomizationOption[]>([]);
  const [link, setLink] = useState<GeneratedLink | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const invoice = invoices.find((item) => item.invoiceNo === invoiceNo);

  async function request<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(`${apiBaseUrl}/api/admin/customization-links${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${accessKey.trim()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined, cache: "no-store"
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error ?? "Unable to contact the customization link API.");
    return payload as T;
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Request failed."); }
    finally { pending.current = false; setBusy(false); }
  }

  function search(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      setLink(null);
      setInvoices([]);
      setInvoiceNo("");
      setOptions([]);
      const result = await request<{ invoices: InvoiceChoice[] }>(`/invoices?q=${encodeURIComponent(query.trim())}`);
      setInvoices(result.invoices);
      setStatus(result.invoices.length ? "" : "No matching invoices are ready for customization.");
    });
  }

  function generate(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      setLink(null);
      setLink(await request<GeneratedLink>("/links", { invoiceNo, options }));
    });
  }

  return <main className="hc-page">
    <Card>
      <h1>Temporary customization links</h1>
      <p>Choose a customer invoice and the artwork to request. Each new link expires after 7 days and replaces the previous temporary link for that invoice.</p>
      <form onSubmit={search}>
        <label className="hc-field"><span>Access key</span><input type="password" autoComplete="off" value={accessKey} onChange={(event) => setAccessKey(event.target.value)} required disabled={busy} /></label>
        <label className="hc-field"><span>Customer name or invoice number</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} minLength={2} maxLength={100} required disabled={busy} /></label>
        <Button type="submit" disabled={busy}>Search invoices</Button>
      </form>
      {invoices.length > 0 ? <form onSubmit={generate}>
        <label className="hc-field"><span>Customer invoice</span>
          <select value={invoiceNo} onChange={(event) => { setInvoiceNo(event.target.value); setOptions([]); setLink(null); }} required disabled={busy}>
            <option value="">Choose an invoice</option>
            {invoices.map((item) => <option key={item.invoiceNo} value={item.invoiceNo}>{item.customerName} · {item.invoiceNo} · {item.quotationNo}</option>)}
          </select>
        </label>
        {invoice ? <fieldset disabled={busy}>
          <legend>Artwork to request</legend>
          {invoice.options.map(({ id, label }) => <div key={id}>
            <label><input type="checkbox" value={id} checked={options.includes(id)} onChange={(event) => {
              setLink(null);
              setOptions(event.target.checked ? [...options, id] : options.filter((option) => option !== id));
            }} /> {label}</label>
          </div>)}
        </fieldset> : null}
        <Button type="submit" disabled={busy || !options.length}>Generate 7-day link</Button>
      </form> : null}
      {link ? <div>
        <label className="hc-field"><span>Customer link</span><input readOnly value={link.url} onFocus={(event) => event.currentTarget.select()} /></label>
        <p>Expires {new Date(link.expiresAt).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur" })} (Malaysia time).</p>
        <Button type="button" onClick={() => void navigator.clipboard.writeText(link.url).then(() => setStatus("Link copied."), () => setStatus("Select the link above to copy it manually."))}>Copy link</Button>
      </div> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      <p role="status">{busy ? "Working…" : status}</p>
    </Card>
  </main>;
}

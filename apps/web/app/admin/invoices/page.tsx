"use client";

import { useState, type FormEvent } from "react";
import { Card } from "../../../components/common/Card";
import { apiBaseUrl } from "../../../lib/api-client";

type ArchivedInvoice = {
  id: string;
  customerName: string;
  eventDates: string;
  eventAddress: string;
  status: string;
  invoiceUrl: string;
};

function driveUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "drive.google.com" ? url.href : null;
  } catch { return null; }
}

export default function InvoiceListPage() {
  const [key, setKey] = useState("");
  const [records, setRecords] = useState<ArchivedInvoice[] | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function openList(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setRecords(null);
    try {
      const response = await fetch(`${apiBaseUrl}/api/admin/archived-invoices`, {
        headers: { Authorization: `Bearer ${key.trim()}` }, cache: "no-store"
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Unable to open invoices.");
      setRecords(data.invoices);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to open invoices.");
    } finally {
      setKey("");
      setBusy(false);
    }
  }

  const filtered = records?.filter((record) => record.customerName?.toLowerCase().includes(search.trim().toLowerCase()));
  return <main className="admin-page"><Card className="admin-card">
    <div className="admin-page-header"><div><h1>Invoice List</h1><p>View invoice PDFs archived in Google Drive.</p></div></div>
    {!records ? <form onSubmit={openList}>
      <label className="hc-field"><span>Invoice viewer access key</span>
        <input type="password" required autoComplete="off" value={key} disabled={busy} onChange={(event) => setKey(event.target.value)} />
      </label>
      <button type="submit" className="hc-button hc-button-primary" disabled={busy}>{busy ? "Loading…" : "View invoices"}</button>
    </form> : <>
      <label className="hc-field"><span>Customer</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Customer</th><th>Event date and time</th><th>Venue</th><th>Event status</th><th>Invoice PDF</th></tr></thead>
        <tbody>{filtered?.map((item) => {
          const url = driveUrl(item.invoiceUrl);
          return <tr key={item.id}><td>{item.customerName}</td><td style={{ whiteSpace: "pre-line" }}>{item.eventDates}</td><td>{item.eventAddress}</td><td>{item.status.replaceAll("_", " ")}</td><td>{url ? <a href={url} target="_blank" rel="noopener noreferrer">View in Drive</a> : "Unavailable"}</td></tr>;
        })}</tbody>
      </table></div>
      {!filtered?.length ? <p>No archived invoices match.</p> : null}
    </>}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </Card></main>;
}

"use client";

import { useEffect, useState } from "react";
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
  const [records, setRecords] = useState<ArchivedInvoice[] | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function loadInvoices() {
      try {
        const response = await fetch(`${apiBaseUrl}/api/admin/archived-invoices`, {
          cache: "no-store", signal: controller.signal
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error ?? "Unable to open invoices.");
        if (!controller.signal.aborted) setRecords(data.invoices);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "Unable to open invoices.");
        }
      }
    }
    void loadInvoices();
    return () => controller.abort();
  }, []);

  const filtered = records?.filter((record) => record.customerName?.toLowerCase().includes(search.trim().toLowerCase()));
  return <main className="admin-page"><Card className="admin-card">
    <div className="admin-page-header"><div><h1>Invoice List</h1><p>View invoice PDFs archived in Google Drive.</p></div></div>
    {records ? <>
      <label className="hc-field"><span>Customer</span><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Customer</th><th>Event date and time</th><th>Venue</th><th>Event status</th><th>Invoice PDF</th></tr></thead>
        <tbody>{filtered?.map((item) => {
          const url = driveUrl(item.invoiceUrl);
          return <tr key={item.id}><td>{item.customerName}</td><td style={{ whiteSpace: "pre-line" }}>{item.eventDates}</td><td>{item.eventAddress}</td><td>{item.status.replaceAll("_", " ")}</td><td>{url ? <a href={url} target="_blank" rel="noopener noreferrer">View in Drive</a> : "Unavailable"}</td></tr>;
        })}</tbody>
      </table></div>
      {!filtered?.length ? <p>No archived invoices match.</p> : null}
    </> : !error ? <p role="status">Loading invoices…</p> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </Card></main>;
}

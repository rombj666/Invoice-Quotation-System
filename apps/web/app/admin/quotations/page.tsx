"use client";

import { useEffect, useState } from "react";
import { Card } from "../../../components/common/Card";
import { formatDateLabel, formatMalaysiaDateInput, formatMoney } from "../../../lib/formatters";
import { loadAllQuotations } from "../../../lib/quotation-storage";
import type { QuotationData } from "../../../types/quotation";

export default function AdminQuotationListPage() {
  const [records, setRecords] = useState<QuotationData[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [dateFilter, setDateFilter] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadAllQuotations().then(setRecords)
      .catch(() => setError("Unable to load quotation inquiries."))
      .finally(() => setLoading(false));
  }, []);

  const term = search.trim().toLowerCase();
  const filtered = records.filter((entry) =>
    (!term || [entry.customer.name, entry.customer.companyName].some((value) => value?.toLowerCase().includes(term))) &&
    (!dateFilter || (entry.createdAt && formatMalaysiaDateInput(entry.createdAt) === dateFilter))
  );
  return <main className="admin-page">
    <Card className="admin-card">
      <div className="admin-page-header"><div><h1>Quotation List</h1><p>View submitted inquiries.</p></div></div>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <div className="admin-list-filters">
        <input aria-label="Search customer or company" placeholder="Search customer or company" value={search} onChange={(event) => setSearch(event.target.value)} />
        <input aria-label="Submitted date" type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} />
      </div>
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Customer</th><th>Company</th><th>Event dates</th><th>Estimated total</th><th>Submitted</th></tr></thead>
        <tbody>{filtered.map((entry) => <tr key={entry.quotationNo}>
          <td>{entry.customer.name}</td>
          <td>{entry.customer.companyName || "—"}</td>
          <td>{entry.serviceDates.map((date) => formatDateLabel(date.serviceDate)).join(", ") || "—"}</td>
          <td>{typeof entry.pricingSnapshot?.total === "number" ? formatMoney(entry.pricingSnapshot.total) : "—"}</td>
          <td>{entry.createdAt ? formatMalaysiaDateInput(entry.createdAt) : "—"}</td>
        </tr>)}</tbody>
      </table></div>
      {loading ? <p role="status">Loading inquiries…</p> : !filtered.length && !error ? <p>No matching inquiries.</p> : null}
    </Card>
  </main>;
}

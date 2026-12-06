"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

const navigation = [
  { href: "/admin", label: "Dashboard", exact: true },
  { href: "/admin/quotations", label: "Quotation List" },
  { href: "/admin/invoices", label: "Invoice List" },
  { href: "/admin/lock-dates", label: "Lock Dates" }
];

export function AdminLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const visible = navigation.some((item) => item.href === pathname);

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!visible) router.replace("/admin");
  }, [visible, router]);

  return (
    <div className="admin-shell">
      <button className="admin-menu-button" type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} aria-controls="admin-sidebar">
        <span aria-hidden="true">☰</span> Menu
      </button>
      {open ? <button className="admin-sidebar-backdrop" type="button" aria-label="Close admin menu" onClick={() => setOpen(false)} /> : null}
      <aside className={`admin-sidebar ${open ? "open" : ""}`} id="admin-sidebar">
        <div className="admin-sidebar-brand">Hour Coffee Admin</div>
        <nav aria-label="Admin navigation">
          {navigation.map((item) => {
            const active = item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(`${item.href}/`);
            return <Link className={active ? "active" : ""} aria-current={active ? "page" : undefined} href={item.href} key={item.href}>{item.label}</Link>;
          })}
        </nav>
      </aside>
      <div className="admin-main">{visible ? children : null}</div>
    </div>
  );
}

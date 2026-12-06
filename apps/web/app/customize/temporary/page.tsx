"use client";

import { useEffect, useState } from "react";
import { Card } from "../../../components/common/Card";
import { CustomizationFlow } from "../[token]/CustomizationFlow";

export default function TemporaryCustomizationPage() {
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    function readLink() { setToken(window.location.hash.slice(1)); }
    readLink();
    window.addEventListener("hashchange", readLink);
    return () => window.removeEventListener("hashchange", readLink);
  }, []);
  if (token && /^hc[12]_[A-Za-z0-9_-]{32}$/.test(token)) return <CustomizationFlow key={token} token={token} temporary />;
  return <main className="hc-page"><Card><h2>Customization</h2><p role="status">{token === null ? "Opening link…" : "This link is invalid. Please request a new link from Hour Coffee."}</p></Card></main>;
}

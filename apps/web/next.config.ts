import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async redirects() {
    return [
      { source: "/admin/quotations/:reference/:rest*", destination: "/admin/quotations", permanent: false },
      { source: "/admin/invoices/:reference/:rest*", destination: "/admin/invoices", permanent: false },
      { source: "/admin/customization-links", destination: "/admin", permanent: false },
      { source: "/admin/product-availability", destination: "/admin", permanent: false }
    ];
  },
  async headers() {
    return [{
      source: "/customize/temporary",
      headers: [
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" }
      ]
    }];
  }
};

export default nextConfig;

import type { Metadata } from "next";
import type { ReactNode } from "react";
import { GoogleAnalytics } from "../components/common/GoogleAnalytics";
import "../styles/globals.css";

export const metadata: Metadata = {
  title: "Hour Coffee Quotation & Invoice System",
  description: "Quotation and invoice flow for Hour Coffee"
};

const GA_MEASUREMENT_ID = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>
        {children}

        {GA_MEASUREMENT_ID ? <GoogleAnalytics measurementId={GA_MEASUREMENT_ID} /> : null}
      </body>
    </html>
  );
}

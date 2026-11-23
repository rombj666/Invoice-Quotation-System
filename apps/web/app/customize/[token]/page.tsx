"use client";

import { useParams } from "next/navigation";
import { CustomizationFlow } from "./CustomizationFlow";

export default function CustomerCustomizationPage() {
  const { token } = useParams<{ token: string }>();
  return <CustomizationFlow token={token} />;
}

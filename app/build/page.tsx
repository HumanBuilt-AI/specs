import type { Metadata } from "next";
import BuildKit from "./build-kit";
import { PageMotion } from "../ui/page-motion.tsx";

export const metadata: Metadata = { title: "Build a brand kit · Specs" };

export default function BuildPage() {
  return (
    <PageMotion>
    <main className="build">
      <BuildKit siteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""} />
    </main>
    </PageMotion>
  );
}

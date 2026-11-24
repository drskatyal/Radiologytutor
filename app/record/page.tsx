import { notFound } from "next/navigation";
import { RecordLabClient } from "./RecordLabClient";

// Internal record/replay sandbox: hidden in production unless the Playwright
// visual test server opts in (playwright.visual.config.ts sets FLOWRAD_DEV_ROUTES).
export const dynamic = "force-dynamic";

export const metadata = { title: "Record & Replay", robots: { index: false } };

export default function RecordDemoPage() {
  if (process.env.NODE_ENV === "production" && process.env.FLOWRAD_DEV_ROUTES !== "1") {
    notFound();
  }
  return <RecordLabClient />;
}

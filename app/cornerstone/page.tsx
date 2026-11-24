import { notFound } from "next/navigation";
import { CornerstoneSpikeClient } from "./CornerstoneSpikeClient";

// Internal viewer comparison spike (includes external Pacsbin iframe): never
// expose in production builds.
export const dynamic = "force-dynamic";

export const metadata = { title: "Viewer comparison", robots: { index: false } };

export default function CornerstoneSpikePage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <CornerstoneSpikeClient />;
}

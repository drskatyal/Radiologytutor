import { headers } from "next/headers";
import { seoForRequest } from "@/lib/hostSeo";
import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Lora, Manrope, Shantell_Sans } from "next/font/google";
import { AppShell } from "@/components/AppShell";
import { demoAuthEnabled } from "@/lib/auth";
import "./globals.css";

export const dynamic = "force-dynamic";

const sans = Manrope({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
});

const serif = Lora({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600", "700"],
  style: ["normal", "italic"],
  variable: "--font-serif",
});

const mono = JetBrains_Mono({
  subsets: ["latin"],
  display: "swap",
  weight: ["400", "500", "600"],
  variable: "--font-mono",
});

const hand = Shantell_Sans({
  subsets: ["latin"],
  display: "swap",
  weight: ["500", "700"],
  variable: "--font-hand",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export async function generateMetadata(): Promise<Metadata> {
  return {
    ...(await seoForRequest(headers())).metadata,
    // Listed in full: once `icons` is set, Next 14 stops emitting the file-based
    // app/icon.svg link, so the SVG favicon is named here alongside the .ico
    // (16/32/48) and the apple touch icon.
    icons: {
      icon: [
        { url: "/favicon.svg", type: "image/svg+xml" },
        { url: "/favicon.ico", sizes: "16x16 32x32 48x48" },
      ],
      apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
    },
  };
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${sans.variable} ${serif.variable} ${mono.variable} ${hand.variable}`}>
      <body className="font-sans">
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){function swallow(e){var r=e.reason||e.error;var m=String((r&&r.message)||e.message||"");if((r&&r.name)==="AbortError"||m.indexOf("samplesPerPixel")!==-1){e.preventDefault();e.stopImmediatePropagation();}}window.addEventListener("unhandledrejection",swallow,true);window.addEventListener("error",swallow,true);})();`,
          }}
        />
        <AppShell demoEnabled={demoAuthEnabled()}>{children}</AppShell>
      </body>
    </html>
  );
}

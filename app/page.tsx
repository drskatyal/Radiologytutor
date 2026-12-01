import { headers } from "next/headers";
import { seoForRequest } from "@/lib/hostSeo";
import { getSession } from "@/lib/auth";
import { Landing } from "@/components/marketing/Landing";
import { LANDING_FAQ } from "@/components/marketing/faq";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  return (await seoForRequest(headers())).metadata;
}

/**
 * Public landing page for radiologists, residents, and registrars.
 */
export default async function HomePage() {
  const session = await getSession();
  const faqSchema = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: LANDING_FAQ.map((item) => ({
      "@type": "Question",
      name: item.q,
      acceptedAnswer: { "@type": "Answer", text: item.a },
    })),
  };

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqSchema) }} />
      <Landing isSignedIn={Boolean(session)} />
    </>
  );
}

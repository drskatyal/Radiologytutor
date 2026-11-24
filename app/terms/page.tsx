import Link from "next/link";

export const metadata = {
  title: "Terms · RadLearn",
  description:
    "Terms of Service for FlowRad Learn (RadLearn): educational-only use, non-HIPAA / no-PHI warranties, voice-likeness terms, and account rules.",
};

export default function TermsPage() {
  return (
    <article className="mx-auto max-w-[680px] px-4 py-16 sm:px-8">
      <p className="text-sm text-secondary">
        <Link href="/" className="font-semibold text-primary hover:text-secondary">
          Home
        </Link>
        <span className="px-2" aria-hidden="true">
          ·
        </span>
        <Link href="/privacy" className="font-semibold text-primary hover:text-secondary">
          Privacy
        </Link>
      </p>

      <h1 className="mt-6 text-4xl font-semibold tracking-tight text-balance">Terms of Service</h1>
      <p className="mt-2 text-xs text-muted">
        Last updated for pre-launch review · Governing entity and legal notice fields below require sign-off prior to general public launch.
      </p>

      <div
        role="note"
        className="mt-6 rounded-xl border border-border bg-elevated p-4 text-sm text-secondary"
      >
        <p className="font-semibold text-primary">
          [LEGAL SIGN-OFF REQUIRED — GOVERNING ENTITY &amp; JURISDICTION]
        </p>
        <p className="mt-1">
          Operator:{" "}
          <span className="font-mono text-xs">[LEGAL_ENTITY_NAME — e.g., FlowRad Ltd / FlowRad Inc.]</span>{" "}
          · Governing Law:{" "}
          <span className="font-mono text-xs">[GOVERNING_LAW_JURISDICTION_PLACEHOLDER]</span> ·
          Legal Contact:{" "}
          <span className="font-mono text-xs">[LEGAL_CONTACT_EMAIL — e.g., legal@flowrad.ai]</span>
        </p>
      </div>

      <div className="mt-8 flex flex-col gap-8 text-base text-secondary text-pretty">
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">
            1. Educational Purpose Only — Not a Medical Device
          </h2>
          <p>
            FlowRad Learn (<strong className="text-primary">RadLearn</strong>) lets educators record
            structured radiology teaching walks and allows learners to review anonymised studies with
            an AI tutor and exam simulator. RadLearn is provided strictly for medical education and
            training. It is <strong className="text-primary">not</strong> cleared or intended as a
            medical device, does not render clinical diagnoses, and must never be used to manage,
            diagnose, or treat a real patient.
          </p>
          <p>
            AI tutor commentary, report feedback, and automated grading reflect the author&apos;s
            teaching context and model outputs and are not clinical opinions.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">
            2. Non-HIPAA Warranty &amp; Strict No-PHI Obligation
          </h2>
          <p>
            Unless separately agreed in a written Business Associate Agreement signed by an
            authorised officer of{" "}
            <span className="font-mono text-xs">[LEGAL_ENTITY_NAME]</span>, RadLearn is{" "}
            <strong className="text-primary">not HIPAA-compliant</strong> and is operated solely for
            de-identified educational materials.
          </p>
          <p>
            You warrant that any DICOM study, screenshot, video capture, case description, or audio
            you upload or speak into RadLearn: (a) is one you have lawful teaching rights to use, and
            (b) contains <strong className="text-primary">no Protected Health Information (PHI)</strong>{" "}
            or personally identifiable patient information, including text burned into ultrasound,
            secondary-capture, or screen-capture pixels or spoken aloud in narration. You must inspect
            flagged series and verify pixel de-identification before publishing any case.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">
            3. Teacher Content &amp; Voice-Likeness Consent
          </h2>
          <p>
            You retain ownership of the original educational cases, teaching points, and narration
            you create. By publishing a public marketplace case, you grant FlowRad Learn and
            authorised learners a non-exclusive licence to view and stream that case within the
            platform; organisation-scoped cases remain visible only within your organisation or
            explicitly shared links.
          </p>
          <p>
            If you choose to enrol a synthetic teaching voice, you confirm that you have the
            authority to submit the voice samples (your own voice or an explicitly authorised
            speaker&apos;s voice) and consent to synthetic speech playback solely for your RadLearn
            teaching sessions until revoked.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">4. Acceptable Use &amp; Suspension</h2>
          <p>
            You may not upload PHI, probe or bypass tenant access controls, redistribute another
            user&apos;s private content or cloned voice outside the platform, or abuse AI/API
            endpoints with automated scraping or excessive scripted traffic. We may suspend accounts
            or unpublish studies that violate no-PHI obligations or platform security.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">5. Account Termination &amp; Contact</h2>
          <p>
            You may stop using RadLearn at any time. Teachers and organisation admins may unpublish
            organisation cases directly; account deletion requests are handled per our{" "}
            <Link href="/privacy" className="font-semibold text-primary underline">
              Privacy Policy
            </Link>{" "}
            or by emailing{" "}
            <span className="font-mono text-xs">[LEGAL_CONTACT_EMAIL — e.g., legal@flowrad.ai]</span>.
          </p>
        </section>
      </div>
    </article>
  );
}

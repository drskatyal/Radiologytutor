import Link from "next/link";

export const metadata = {
  title: "Privacy · RadLearn",
  description:
    "How FlowRad Learn (RadLearn) handles accounts, anonymised teaching imaging, subprocessors, voice consent, and data deletion.",
};

export default function PrivacyPage() {
  return (
    <article className="mx-auto max-w-[680px] px-4 py-16 sm:px-8">
      <p className="text-sm text-secondary">
        <Link href="/" className="font-semibold text-primary hover:text-secondary">
          Home
        </Link>
        <span className="px-2" aria-hidden="true">
          ·
        </span>
        <Link href="/terms" className="font-semibold text-primary hover:text-secondary">
          Terms
        </Link>
      </p>

      <h1 className="mt-6 text-4xl font-semibold tracking-tight text-balance">Privacy Policy</h1>
      <p className="mt-2 text-xs text-muted">
        Last updated for pre-launch review · Operator contact fields marked below require legal sign-off prior to general public launch.
      </p>

      <div
        role="note"
        className="mt-6 rounded-xl border border-border bg-elevated p-4 text-sm text-secondary"
      >
        <p className="font-semibold text-primary">
          [LEGAL SIGN-OFF REQUIRED — OPERATOR ENTITY &amp; CONTACT DETAILS]
        </p>
        <p className="mt-1">
          Data Controller:{" "}
          <span className="font-mono text-xs">[LEGAL_ENTITY_NAME — e.g., FlowRad Ltd / FlowRad Inc.]</span>{" "}
          · Registered Address:{" "}
          <span className="font-mono text-xs">[REGISTERED_POSTAL_ADDRESS_PLACEHOLDER]</span> ·
          Privacy Contact:{" "}
          <span className="font-mono text-xs">[PRIVACY_CONTACT_EMAIL — e.g., privacy@flowrad.ai]</span>
        </p>
      </div>

      <div className="mt-8 flex flex-col gap-8 text-base text-secondary text-pretty">
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">1. Scope &amp; Non-HIPAA Notice</h2>
          <p>
            FlowRad Learn (<strong className="text-primary">RadLearn</strong>) is an educational
            radiology teaching platform. It is <strong className="text-primary">not</strong> a covered
            entity or business associate under HIPAA (unless a separate written Business Associate
            Agreement has been explicitly executed offline), is not a medical device, and must not
            be used for clinical diagnosis, triage, or patient care.
          </p>
          <p>
            <strong className="text-primary">No Protected Health Information (PHI):</strong> Do not
            upload studies, reports, audio narration, or microphone input that identify any real
            patient. Standard DICOM header identifiers (such as PatientName, PatientID, birth dates,
            accession numbers, and referring physicians) are scrubbed before storage; however,
            uploaders remain responsible for verifying that no burned-in pixel identifiers, voice
            identifiers, or free-text patient references are submitted.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">2. Information We Collect</h2>
          <p>
            <strong className="text-primary">Account &amp; authentication data:</strong> Your name,
            email address, authentication provider identifier, organisation memberships, and assigned
            roles (student, teacher/author, admin, or platform administrator).
          </p>
          <p>
            <strong className="text-primary">Session &amp; security cookies:</strong> Essential
            HTTP-only session cookies (<code className="text-xs">fv_session</code> across{" "}
            <code className="text-xs">*.flowrad.ai</code>, Better Auth session cookies, and scoped
            share/demo cookies where enabled) plus viewer preferences. We do not set third-party
            advertising or behavioural tracking cookies.
          </p>
          <p>
            <strong className="text-primary">Educational &amp; authoring content:</strong> Anonymised
            DICOM studies, case annotations, findings, narration audio clips, viewport interaction
            journals, spoken/typed learner questions, clinical report drafts, and exam attempts.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">
            3. Voice-Likeness &amp; Microphone Audio
          </h2>
          <p>
            When a teacher enrols a synthetic teaching voice in Studio, explicit consent is recorded
            before voice samples are sent to our speech synthesis provider solely to generate that
            teacher&apos;s educational narration within RadLearn. Teachers may revoke consent and
            request deletion of their enrolled voice profile at any time.
          </p>
          <p>
            Learner and author microphone audio is processed strictly to transcribe questions, voice
            navigation commands, or narration, and to deliver interactive tutoring and exam grading.
          </p>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">4. Infrastructure Subprocessors</h2>
          <p>RadLearn relies on the following technical subprocessors to operate the service:</p>
          <ul className="list-disc space-y-2 pl-5">
            <li>
              <strong className="text-primary">Google Cloud Platform (GCP):</strong> Application
              hosting (Cloud Run), private object storage (Cloud Storage), anonymised imaging
              archive (Cloud Healthcare API DICOM store), and unified authentication (Google Cloud
              Identity Platform).
            </li>
            <li>
              <strong className="text-primary">MongoDB Atlas:</strong> Managed database storage for
              users, organisations, cases, findings, courses, and learning/exam records.
            </li>
            <li>
              <strong className="text-primary">Google Gemini API:</strong> Speech transcription,
              tutoring responses, report coaching, structured extraction, and text-to-speech.
            </li>
            <li>
              <strong className="text-primary">ElevenLabs:</strong> Optional teacher voice cloning
              and custom tutor speech synthesis when a teacher opts in and the feature is active.
            </li>
            <li>
              <strong className="text-primary">Cloudflare:</strong> Edge DNS, TLS termination, and
              reverse-proxy routing across <code className="text-xs">*.flowrad.ai</code>.
            </li>
          </ul>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-primary">
            5. Access, Export &amp; Account Deletion
          </h2>
          <p>
            To request a copy of your account data, revoke a cloned voice profile, or permanently
            delete your personal account data, email{" "}
            <span className="font-mono text-xs">[PRIVACY_CONTACT_EMAIL — e.g., privacy@flowrad.ai]</span>{" "}
            from your registered account address with your full name and organisation name.
          </p>
          <p>
            After verifying account ownership, we will delete your user record, memberships,
            personal learning/exam records, and enrolled Studio voice data (and send written
            confirmation once completed, subject to any legal retention obligations or shared
            organisation cases managed by an institution administrator).
          </p>
        </section>
      </div>
    </article>
  );
}

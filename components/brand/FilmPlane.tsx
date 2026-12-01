import { cn } from "@/components/ui/cn";

/**
 * Clinical scan plate thumbnail: pure-black DICOM frame with modality-aware
 * radiological imagery (real axial CT for thoracic studies, high-contrast
 * anatomical cross-sections for MR/neuro/abdomen/MSK), subtle corner telemetry,
 * and a clinical reticle mark.
 */
export function FilmPlane({
  modality,
  system,
  className,
  children,
}: {
  modality?: string;
  system?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  const mod = (modality || "CT").slice(0, 4).toUpperCase();
  const sys = (system || "").toLowerCase();
  const isMr = mod.startsWith("MR");
  const isNeuro = sys.includes("neuro") || sys.includes("brain") || sys.includes("head");
  const isAbdomen = sys.includes("abdom") || sys.includes("gi") || sys.includes("pelvis");
  const isMsk = sys.includes("msk") || sys.includes("bone") || sys.includes("spine") || sys.includes("ortho");
  const useChestCtPhoto =
    !isMr && !isNeuro && !isAbdomen && !isMsk && (mod === "CT" || sys.includes("chest") || sys.includes("thorac"));

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-lg border border-black/20 bg-imaging shadow-inner ring-1 ring-inset ring-white/[0.08]",
        className
      )}
    >
      {useChestCtPhoto ? (
        <img
          src="/brand/hero-nodule.jpg"
          alt=""
          loading="lazy"
          draggable={false}
          className="h-full w-full object-cover object-center opacity-90 transition-transform duration-300 ease-draw group-hover:scale-[1.04]"
        />
      ) : isNeuro || (isMr && !isMsk && !isAbdomen) ? (
        <svg viewBox="0 0 120 84" className="h-full w-full" aria-hidden="true">
          <defs>
            <radialGradient id="mr-brain-grad" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#6B7280" stopOpacity="0.65" />
              <stop offset="72%" stopColor="#374151" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#111315" stopOpacity="1" />
            </radialGradient>
          </defs>
          <rect width="120" height="84" fill="#000" />
          {/* Outer skull table */}
          <ellipse cx="60" cy="42" rx="34" ry="31" fill="none" stroke="#9CA3AF" strokeOpacity="0.35" strokeWidth="2.5" />
          {/* Cerebral parenchyma */}
          <ellipse cx="60" cy="42" rx="30" ry="27" fill="url(#mr-brain-grad)" />
          {/* Interhemispheric fissure */}
          <line x1="60" y1="16" x2="60" y2="68" stroke="#090A0C" strokeWidth="1.4" />
          {/* Lateral ventricles */}
          <path d="M57 32 C51 35, 51 49, 57 52 C55 46, 55 38, 57 32 Z" fill="#0B0C0E" />
          <path d="M63 32 C69 35, 69 49, 63 52 C65 46, 65 38, 63 32 Z" fill="#0B0C0E" />
          {/* Focal T2/FLAIR hyperintense lesion + reticle */}
          <circle cx="74" cy="36" r="4.2" fill="#E5E7EB" fillOpacity="0.82" />
          <circle cx="74" cy="36" r="8" fill="none" stroke="#FFD447" strokeWidth="1.2" strokeOpacity="0.9" />
        </svg>
      ) : isAbdomen ? (
        <svg viewBox="0 0 120 84" className="h-full w-full" aria-hidden="true">
          <rect width="120" height="84" fill="#000" />
          {/* Abdominal contour */}
          <ellipse cx="60" cy="43" rx="42" ry="28" fill="#1F2329" stroke="#6B7280" strokeOpacity="0.3" strokeWidth="1.5" />
          {/* Liver */}
          <path d="M24 38 C24 23, 52 20, 58 31 C60 39, 44 48, 30 48 C25 46, 24 42, 24 38 Z" fill="#4B5563" fillOpacity="0.8" />
          {/* Spleen */}
          <ellipse cx="88" cy="44" rx="9" ry="12" fill="#4B5563" fillOpacity="0.7" />
          {/* Vertebral body & aorta */}
          <rect x="55" y="51" width="10" height="10" rx="3" fill="#D1D5DB" fillOpacity="0.82" />
          <circle cx="62" cy="45" r="4" fill="#E5E7EB" fillOpacity="0.88" />
          {/* Focal liver lesion + reticle */}
          <circle cx="38" cy="34" r="4" fill="#111315" stroke="#D1D5DB" strokeWidth="1" />
          <circle cx="38" cy="34" r="8" fill="none" stroke="#FFD447" strokeWidth="1.2" strokeOpacity="0.9" />
        </svg>
      ) : (
        <svg viewBox="0 0 120 84" className="h-full w-full" aria-hidden="true">
          <rect width="120" height="84" fill="#000" />
          {/* MSK / Spine architectural sagittal profile */}
          <rect x="44" y="10" width="32" height="24" rx="5" fill="#374151" stroke="#9CA3AF" strokeOpacity="0.35" strokeWidth="1.5" />
          <rect x="44" y="42" width="32" height="26" rx="5" fill="#2D333B" stroke="#9CA3AF" strokeOpacity="0.35" strokeWidth="1.5" />
          <rect x="47" y="36" width="26" height="4" rx="2" fill="#111315" />
          <circle cx="66" cy="38" r="7" fill="none" stroke="#FFD447" strokeWidth="1.2" strokeOpacity="0.9" />
          <circle cx="66" cy="38" r="1.8" fill="#FFD447" />
        </svg>
      )}

      {/* Subtle clinical reticle accent on real CT photo */}
      {useChestCtPhoto && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-[68%] top-[38.6%] flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-ink/90 bg-ink/10"
        >
          <span className="h-1 w-1 rounded-full bg-ink" />
        </span>
      )}

      {/* Bottom dark scrim for legible DICOM telemetry */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/85 via-black/40 to-transparent"
      />

      {/* Corner modality HUD tag */}
      <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-white ring-1 ring-white/15">
        {mod}
      </span>

      {children}
    </div>
  );
}

import { Spinner } from "@/components/ui";

export default function CaseLoading() {
  return (
    <div className="flex h-dvh w-full items-center justify-center bg-imaging text-white">
      <div className="flex items-center gap-2.5 text-sm text-white/80">
        <Spinner size="sm" label="Opening case" />
        Opening case…
      </div>
    </div>
  );
}

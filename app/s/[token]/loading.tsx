import { Spinner } from "@/components/ui";

export default function SharedCaseLoading() {
  return (
    <div className="flex h-dvh w-full items-center justify-center bg-imaging text-white">
      <div className="flex items-center gap-2.5 text-sm text-white/80">
        <Spinner size="sm" label="Opening study" />
        Opening study…
      </div>
    </div>
  );
}

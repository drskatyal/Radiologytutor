import { PageContainer, Skeleton } from "@/components/ui";

export default function StudioLoading() {
  return (
    <div className="bg-canvas">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-8 sm:px-8">
        <Skeleton className="h-8 w-44" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <PageContainer className="flex flex-col gap-6 pb-16">
        <div className="grid gap-4 sm:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-32 w-full rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-48 w-full rounded-xl" />
      </PageContainer>
    </div>
  );
}

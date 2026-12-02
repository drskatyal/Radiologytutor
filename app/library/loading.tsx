import { PageContainer, Skeleton } from "@/components/ui";

export default function LibraryLoading() {
  return (
    <div className="bg-canvas">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-8 sm:px-8">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-44" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <PageContainer className="flex flex-col gap-6 pb-16">
        <div className="flex items-center gap-3">
          <Skeleton className="h-10 flex-1 rounded-lg" />
          <Skeleton className="h-10 w-20 rounded-lg" />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-44 w-full rounded-2xl" />
          ))}
        </div>
      </PageContainer>
    </div>
  );
}

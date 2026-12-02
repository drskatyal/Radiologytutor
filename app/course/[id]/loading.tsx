import { PageContainer, Skeleton } from "@/components/ui";

export default function CourseLoading() {
  return (
    <div className="bg-canvas">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-8 sm:px-8">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-72 max-w-full" />
        <Skeleton className="h-4 w-96 max-w-full" />
        <div className="flex gap-2">
          <Skeleton className="h-6 w-20 rounded-full" />
          <Skeleton className="h-6 w-24 rounded-full" />
        </div>
      </div>
      <PageContainer className="flex flex-col gap-4 pb-16">
        <Skeleton className="h-6 w-36" />
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </PageContainer>
    </div>
  );
}

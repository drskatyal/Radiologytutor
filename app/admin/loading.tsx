import { PageContainer, Skeleton } from "@/components/ui";

export default function AdminLoading() {
  return (
    <div className="bg-canvas">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-8 sm:px-8">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
      <PageContainer className="flex flex-col gap-4 pb-16">
        <Skeleton className="h-10 w-64 rounded-lg" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </PageContainer>
    </div>
  );
}

import { OpportunitiesClient } from "@/features/opportunities/opportunities-client";
import { loadOpportunitiesPageData } from "@/features/opportunities/page-loader";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";

export default async function OpportunitiesPage({
  searchParams,
}: {
  searchParams: Promise<{
    opportunityId?: string;
    preset?: string;
    risk?: string;
    sort?: string;
    mine?: string;
    overdue?: string;
    action?: string;
  }>;
}) {
  const {
    businessLoopGapSummary,
    companies,
    currentUserId,
    customerIntakeEntries,
    initialFilters,
    initialOpportunityId,
    memberships,
    opportunities,
    workspaceDingTalkWorkProgress,
  } = await loadOpportunitiesPageData(searchParams);

  return (
    <>
      {customerIntakeEntries.length > 0 && (
        <div className="flex flex-wrap gap-3 pb-3" data-customer-intake>
          {customerIntakeEntries.map(entry => (
            <Link className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm" key={entry.href} href={entry.href}>
              {entry.label}<Badge variant="neutral">{entry.pendingCount}</Badge>
            </Link>
          ))}
        </div>
      )}
      <OpportunitiesClient
        opportunities={opportunities}
        companies={companies}
        memberships={memberships}
        currentUserId={currentUserId}
        workspaceDingTalkWorkProgress={workspaceDingTalkWorkProgress}
        initialOpportunityId={initialOpportunityId}
        initialFilters={initialFilters}
        businessLoopGapSummary={businessLoopGapSummary}
      />
    </>
  );
}

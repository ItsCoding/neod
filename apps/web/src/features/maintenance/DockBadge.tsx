import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { trpcClient } from "@/lib/trpc";
import { badgeKey } from "./keys";

/** How often the Dock asks how many targets have security updates waiting and how many findings with a fix are on public targets. */
const BADGE_MS = 60_000;

function Count({ children }: { children: (security: number) => ReactNode }) {
	const query = useQuery({
		queryKey: badgeKey,
		queryFn: () => trpcClient.maintenance.badge.query(),
		refetchInterval: BADGE_MS,
	});
	return (
		<>{children((query.data?.security ?? 0) + (query.data?.vulns ?? 0))}</>
	);
}

/**
 * Feeds the Dock's badge of Maintenance: the targets with security updates waiting plus the findings with a fix on public targets. Asked only while the app is in
 * this desktop (the `updates` feature is on); otherwise the badge is 0 and nothing is requested.
 */
export function MaintenanceBadge({
	enabled,
	children,
}: {
	enabled: boolean;
	children: (security: number) => ReactNode;
}) {
	if (!enabled) return <>{children(0)}</>;
	return <Count>{children}</Count>;
}

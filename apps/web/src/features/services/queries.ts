import type { ServiceApp } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";

/** The gateway's routes the desktop can show (`desktop.services.list`). */
export const servicesKey = ["desktop", "services"] as const;
/** The gateway status the Web address and Settings pages already read; its `names` give the zone. */
export const gatewayStatusKey = ["network", "gateway", "status"] as const;

/** The server answers `desktop.services.*` only with all three features on. */
export function useServiceFeatures(): boolean {
	const features = useFeatures();
	return Boolean(
		features?.includes("desktop") &&
			features.includes("desktop.services") &&
			features.includes("gateway"),
	);
}

export function useServices() {
	const enabled = useServiceFeatures();
	return useQuery({
		queryKey: servicesKey,
		queryFn: () => trpcClient.desktop.services.list.query(),
		enabled,
		staleTime: 15_000,
		// A route the server has not looked at yet has no `iconUrl` key (`null` is "looked, none"): the server is finding
		// its icon, which takes seconds, so ask again until every route is settled. The list also refreshes on window focus.
		refetchInterval: (query) =>
			query.state.data?.some((s) => s.iconUrl === undefined) ? 3000 : false,
	});
}

/**
 * Every route of one owner: a stack's internal names, a machine's web addresses, a custom app. Empty while unknown or when
 * the owner has none. An owner can have several (one app per route), so a caller never takes "the" route.
 */
export function useServicesOf(
	kind: ServiceApp["owner"]["kind"],
	name: string,
): ServiceApp[] {
	return (
		useServices().data?.filter(
			(s) => s.owner.kind === kind && s.owner.name === name,
		) ?? []
	);
}

/** One route (one name of an owner): the desktop shows it, or undefined while it is unknown or not shown. */
export function useServiceByRoute(routeId: string): ServiceApp | undefined {
	return useServices().data?.find((s) => s.routeId === routeId);
}

/** The zone (`<sub>.<base>`) of the gateway, or null while unknown or when it has no names. */
export function useGatewayNames() {
	const enabled = useServiceFeatures();
	return useQuery({
		queryKey: gatewayStatusKey,
		queryFn: () => trpcClient.network.gateway.status.query(),
		enabled,
		staleTime: 60_000,
	});
}

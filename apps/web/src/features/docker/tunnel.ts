import type {
	CloudflareStatus,
	Exposure,
	IdentityProvider,
	PublicHostname,
} from "@neo/shared";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import type { StatusKind } from "@/components/ui/status-dot";
import {
	cloudflareKey,
	stackDetailKey,
	stacksKey,
} from "@/features/docker/queries";
import { servicesKey } from "@/features/services/queries";
import { trpcClient } from "@/lib/trpc";

export const hostnamesKey = ["docker", "hostnames"] as const;
/** `cloudflare.config`: the ingress list neo keeps in Cloudflare (it holds every public name). */
export const cloudflareConfigKey = [
	"settings",
	"cloudflare",
	"config",
] as const;
export const publishingKey = (name: string) =>
	["docker", "publishing", name] as const;
/** The public names of one machine (`machines.hostnames.list`). */
export const machineHostnamesKey = (name: string) =>
	["machines", "hostnames", name] as const;
export const idpsKey = ["settings", "cloudflare", "idps"] as const;

/** `cloudflare.status`. Only asked for when the `docker.tunnel` feature is on (`enabled`). */
export function useTunnelStatus(enabled: boolean) {
	return useQuery({
		queryKey: cloudflareKey,
		queryFn: (): Promise<CloudflareStatus> =>
			trpcClient.cloudflare.status.query(),
		enabled,
		refetchInterval: 15_000,
	});
}

/**
 * After a public or internal name of a stack or machine changed: everything that shows the names asks again (the stack's
 * own publishing, the public list, the Cloudflare config, the stack list and header, the desktop's service list).
 */
export function refreshPublishing(
	queryClient: QueryClient,
	scope: { stack?: string; machine?: string },
) {
	const keys: (readonly unknown[])[] = [hostnamesKey, cloudflareConfigKey];
	if (scope.stack) {
		keys.push(
			publishingKey(scope.stack),
			stackDetailKey(scope.stack),
			stacksKey,
			servicesKey,
		);
	}
	if (scope.machine) {
		keys.push(machineHostnamesKey(scope.machine), servicesKey);
	}
	// a deliberate change gives a name that is still pending its few minutes of polling again
	for (const queryKey of keys)
		for (const query of queryClient.getQueryCache().findAll({ queryKey }))
			unsettledSince.delete(query);
	return Promise.all(
		keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
	);
}

/** How often a list with a name that is still being set up is asked again, and for how long before it gives up. */
export const UNSETTLED_POLL_MS = 4_000;
const UNSETTLED_GIVE_UP_MS = 3 * 60_000;

const unsettledSince = new WeakMap<object, { sig: string; since: number }>();

/**
 * A `refetchInterval` for a query whose data can hold names that are still being set up on the server (a DNS record
 * waiting, a route not yet checked): asks again every few seconds while `pendingOf(data)` lists something, and stops
 * when nothing is pending or after a few minutes for the same pending names.
 */
export function pollWhileUnsettled<T>(pendingOf: (data: T) => string[]) {
	return (query: { state: { data: T | undefined } }): number | false => {
		const pending = query.state.data ? pendingOf(query.state.data) : [];
		if (pending.length === 0) {
			unsettledSince.delete(query);
			return false;
		}
		const sig = pending.join("|");
		const seen = unsettledSince.get(query);
		if (!seen || seen.sig !== sig) {
			unsettledSince.set(query, { sig, since: Date.now() });
			return UNSETTLED_POLL_MS;
		}
		return Date.now() - seen.since < UNSETTLED_GIVE_UP_MS
			? UNSETTLED_POLL_MS
			: false;
	};
}

/** The public names whose DNS record is still being made. */
export const pendingHostnames = (list: readonly PublicHostname[]): string[] =>
	list.filter((h) => h.dns === "pending").map((h) => h.hostname);

/** What is still being set up in a stack's publishing: public names with a DNS record to come, internal routes not yet checked. */
export const pendingNames = (e: Exposure): string[] => [
	...pendingHostnames(e.hostnames),
	...e.internal
		.filter((n) => n.enabled && n.routeId !== null && n.check === null)
		.map((n) => n.id),
];

/** `cloudflare.hostnames`: every public name of every stack. */
export function usePublicHostnames(enabled: boolean) {
	return useQuery({
		queryKey: hostnamesKey,
		queryFn: (): Promise<PublicHostname[]> =>
			trpcClient.cloudflare.hostnames.query(),
		enabled,
		refetchInterval: pollWhileUnsettled<PublicHostname[]>(pendingHostnames),
	});
}

/** `cloudflare.access.providers`: the login methods of the Zero Trust account, asked of Cloudflare every time it is opened. */
export function useIdentityProviders(enabled: boolean) {
	return useQuery({
		queryKey: idpsKey,
		queryFn: () => trpcClient.cloudflare.access.providers.query(),
		enabled,
		gcTime: 0,
		staleTime: 0,
		refetchOnWindowFocus: false,
	});
}

/** The state dot of the tunnel in the Docker chrome (the chip, the sidebar item): no tunnel is a stopped dot. */
export function tunnelKind(status: CloudflareStatus | undefined): StatusKind {
	const tunnel = status?.tunnel ?? null;
	if (!tunnel) return "stopped";
	return tunnel.state === "healthy"
		? "running"
		: tunnel.state === "degraded"
			? "warn"
			: "error";
}

/** The tunnel's state in a word: "connected", its state, or "not set up"; empty while the status loads. */
export function tunnelText(status: CloudflareStatus | undefined): string {
	if (!status) return "";
	if (!status.tunnel) return "not set up";
	return status.tunnel.state === "healthy" ? "connected" : status.tunnel.state;
}

/** The words for one provider id: its name from the last known list, or a neutral phrase (never the raw id as a name). */
export function idpName(
	id: string,
	known: readonly IdentityProvider[] | null | undefined,
): string {
	return known?.find((p) => p.id === id)?.name ?? "an unknown login method";
}

/**
 * The login methods a name accepts: its own selection, else the default list. Null for a public name, or while the status
 * is not there yet.
 */
export function loginMethodNames(
	h: Pick<PublicHostname, "access">,
	status: CloudflareStatus | undefined,
): { names: string[]; own: boolean } | null {
	const idps = status?.access?.idps;
	if (h.access.mode !== "access" || !idps) return null;
	const own = h.access.idpIds !== undefined && h.access.idpIds.length > 0;
	const ids = own ? (h.access.idpIds ?? []) : idps.defaultIds;
	return { names: ids.map((id) => idpName(id, idps.known)), own };
}

/** "Login: Microsoft Entra ID, Authentik (default)" for a protected name; "Login: none chosen yet" when no method applies. */
export function loginText(
	h: Pick<PublicHostname, "access">,
	status: CloudflareStatus | undefined,
): string {
	const login = loginMethodNames(h, status);
	if (!login) return "";
	return login.names.length > 0
		? `Login: ${login.names.join(", ")}${login.own ? "" : " (default)"}`
		: "Login: none chosen yet";
}

export const policyText = (
	h: Pick<PublicHostname, "access">,
	status?: CloudflareStatus,
) => {
	if (h.access.mode !== "access") return "Public";
	const login = loginMethodNames(h, status);
	return `Allow: ${h.access.emails.join(", ")}${
		login
			? login.names.length > 0
				? ` · sign in with ${login.names.join(", ")}${login.own ? "" : " (default)"}`
				: " · no login method chosen"
			: ""
	}`;
};

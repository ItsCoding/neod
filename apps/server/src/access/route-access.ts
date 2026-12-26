import {
	type AppId,
	type GatewayRoute,
	type Level,
	NETWORKS,
	type Policy,
} from "@neo/shared";

const RANK: Record<Level, number> = { hidden: 0, view: 1, full: 2 };

/**
 * Which VS Code servers a change of the policy concerns, by their owner: those of an app whose level went down on some
 * network, and all of them when the LAN's ranges changed or a sign-in was switched off. Null: none. Asked besides the
 * grants, which run out while a window they opened goes on.
 */
export function vscodeToCut(
	before: Policy,
	after: Policy,
): ((ownerId: string) => boolean) | null {
	const lowered = (app: AppId) =>
		NETWORKS.some(
			(n) => RANK[after.levels[app][n]] < RANK[before.levels[app][n]],
		);
	if (
		lowered("serviceApps") ||
		before.extraLan.join() !== after.extraLan.join() ||
		NETWORKS.some((n) => before.signin[n].allowed && !after.signin[n].allowed)
	)
		return () => true;
	const host = lowered("hostTerminal");
	const others = lowered("shells");
	if (!host && !others) return null;
	return (ownerId) =>
		vscodeShellApp(ownerId) === "hostTerminal" ? host : others;
}

/** The app a VS Code server goes by: it is a shell, of this host or of another computer. */
export const vscodeShellApp = (ownerId: string): "hostTerminal" | "shells" =>
	ownerId === "host" ? "hostTerminal" : "shells";

/** The apps a window of a desktop-only route needs full access to. */
export const appsOfRoute = (
	route: Pick<GatewayRoute, "owner">,
): readonly AppId[] =>
	route.owner.kind === "vscode"
		? ["serviceApps", vscodeShellApp(route.owner.id)]
		: ["serviceApps"];

/**
 * Whether these levels open a window of this route: the one rule for the ticket, for its exchange and for what was handed
 * out before the policy changed.
 */
export const mayOpenRoute = (
	levels: Record<AppId, Level>,
	route: Pick<GatewayRoute, "owner">,
): boolean => appsOfRoute(route).every((app) => levels[app] === "full");

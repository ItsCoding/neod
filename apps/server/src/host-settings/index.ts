import type { HelperClient, HostTime } from "@neo/host";
import {
	type HelperArgs,
	type HelperOp,
	type HostTimeView,
	NeoError,
	OLDER_HELPER_TEXT,
	UNKNOWN_HELPER_OPERATION,
} from "@neo/shared";
import { levelsOn } from "../access/enforce.js";
import type { Context } from "../context.js";

// Settings > Date, time & name, on the server's side: what stands in the way of a restart of neod, and what neod says when
// the root helper cannot make a change.

const isOlderHelper = (error: unknown) =>
	error instanceof NeoError &&
	error.code === "INVALID" &&
	error.message === UNKNOWN_HELPER_OPERATION;

/** One helper call; an older helper answers with one sentence instead of "Unknown operation". */
export async function callHostHelper<O extends HelperOp>(
	helper: HelperClient,
	op: O,
	args: HelperArgs<O>,
): Promise<void> {
	try {
		await helper.call(op, args);
	} catch (error) {
		if (isOlderHelper(error))
			throw new NeoError("UNAVAILABLE", OLDER_HELPER_TEXT);
		throw error;
	}
}

/** Whether the running helper can make these changes. Asking changes nothing. */
export async function helperState(
	helper: HelperClient,
): Promise<HostTimeView["helper"]> {
	try {
		await helper.call("host.settings.check", {});
		return "ready";
	} catch (error) {
		return isOlderHelper(error) ? "old" : "down";
	}
}

/**
 * Where the panel is opened now: the origins of `NEO_ORIGINS` that are built from the server's name and follow a rename
 * (plain http and Tailscale's names, as in install/host/set-name.sh), the HTTPS names a rename leaves alone, and the origin
 * with the server's address. None of them once the panel answers over its HTTPS names only.
 */
export function openedAt(deps: {
	origins: string[];
	hostName: string;
	/** The name neod started with: until it restarts, the addresses it answers on are built from that one. */
	runningName: string;
	lan: string | null;
	locked: boolean;
}): HostTimeView["open"] {
	const { origins, lan, locked } = deps;
	if (locked) return { byName: [], kept: [], byAddress: null, locked };
	const names = [deps.hostName, deps.runningName].map((name) =>
		(name.split(".")[0] ?? "").toLowerCase(),
	);
	const hostOf = (origin: string) => URL.parse(origin)?.hostname ?? "";
	const ownHttps = (o: string) =>
		o.startsWith("https://") && !hostOf(o).endsWith(".ts.net");
	return {
		byName: origins.filter(
			(o) => !ownHttps(o) && names.includes(hostOf(o).split(".")[0] ?? ""),
		),
		kept: origins.filter(ownHttps),
		byAddress: origins.find((o) => hostOf(o) === lan) ?? null,
		locked,
	};
}

export function timeOf(host: { time?: HostTime }): HostTime {
	if (!host.time)
		throw new NeoError("UNAVAILABLE", "This host cannot tell its time");
	return host.time;
}

/**
 * Refuses a change that restarts neod while something is under way that the restart would cut into (`cutSources` in
 * gate.ts). The helper refuses on its own while an update or an apt run is on.
 */
export function refuseWhileBusy(
	ctx: Pick<Context, "services" | "deps" | "network">,
): void {
	const what = ctx.services?.restart?.running((app) => {
		const level = levelsOn(ctx.deps.db, ctx.network)[app];
		return level === "view" || level === "full";
	});
	if (what)
		throw new NeoError("CONFLICT", `neod has to restart for this. ${what}`);
}

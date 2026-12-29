import type { OpsServiceState, OpsUnitFact } from "@neo/shared";

// From what systemd says about the units of a row to the one word the page shows. A computer that did not answer is `unknown`, never
// `down`: what is not known is no fault. Nor is a service at rest: the installer enables units long before anybody sets up what they
// are for, so `enabled` says nothing about whether one should run. The feature it belongs to does.

/** Longer than this between "started" and "running" is no start any more. */
const STARTING_MS = 30_000;
/** So many restarts by systemd itself within an hour: it runs, but something is wrong with it. */
export const OFTEN = 3;

/**
 * What it means that an enabled unit does not run: `down` it should, `off` it should not (never set up, or switched off on
 * purpose), `healthy` it runs only when there is something to do, `unknown` nobody can say.
 */
export type AtRest = "down" | "off" | "healthy" | "unknown";

export interface RowState {
	state: OpsServiceState;
	detail: string | null;
}

const RANK: RowState["state"][] = [
	"off",
	"healthy",
	"unknown",
	"restarting",
	"degraded",
	"down",
];

const how = (unit: OpsUnitFact): string => {
	if (unit.result === "exit-code" && unit.exitStatus !== null)
		return `It ended with exit code ${unit.exitStatus}.`;
	if (unit.result === "timeout") return "It did not start or stop in time.";
	if (unit.result === "oom-kill")
		return "It was ended because the memory was full.";
	if (unit.result === "signal" || unit.result === "core-dump")
		return "It crashed.";
	if (unit.result === "start-limit-hit")
		return "It failed again and again, and systemd gave up.";
	return "It failed.";
};

const REST: Record<AtRest, string | null> = {
	down: "It is not running.",
	unknown: "It is not running, and neod cannot tell whether it should.",
	off: null,
	healthy: null,
};

function unitState(
	unit: OpsUnitFact,
	now: number,
	often: number,
	atRest: AtRest,
): RowState | null {
	switch (unit.active) {
		case "failed":
			// it failed before it was switched off
			return atRest === "off"
				? { state: "off", detail: null }
				: { state: "down", detail: how(unit) };
		case "active":
		case "reloading":
		case "refreshing":
			return often >= OFTEN
				? {
						state: "degraded",
						detail: `It was restarted ${often} times within the last hour because it ended by itself.`,
					}
				: { state: "healthy", detail: null };
		case "activating":
			if (unit.sub === "auto-restart" || often >= OFTEN)
				return {
					state: "degraded",
					detail: "It ends by itself and is started again and again.",
				};
			return unit.changedAt !== null && now - unit.changedAt > STARTING_MS
				? { state: "degraded", detail: "It does not finish starting." }
				: { state: "restarting", detail: null };
		case "deactivating":
			return { state: "restarting", detail: null };
		case "inactive":
			if (!unit.enabled.startsWith("enabled"))
				return { state: "off", detail: null };
			return { state: atRest, detail: REST[atRest] };
		default:
			return null;
	}
}

/**
 * The worst of the units that are there; null when none is. `now` is the clock of that computer, `often` how many times systemd
 * restarted a unit within the last hour, `atRest` what it means that one does not run.
 */
export function rowState(
	units: readonly OpsUnitFact[],
	now: number,
	often: (unit: string) => number = () => 0,
	atRest: (unit: string) => AtRest = () => "unknown",
): RowState | null {
	const there = units.filter((unit) => unit.load === "loaded");
	const active = new Set(
		there.filter((u) => u.active === "active").map((u) => u.unit),
	);
	let worst: RowState | null = null;
	for (const unit of there) {
		// started by its socket when somebody asks: until then it rests. And a service that runs answers without its socket
		const [name, kind] = unit.unit.split(/\.(?=[a-z]+$)/);
		if (
			unit.active === "inactive" &&
			active.has(`${name}.${kind === "socket" ? "service" : "socket"}`)
		)
			continue;
		const state = unitState(unit, now, often(unit.unit), atRest(unit.unit));
		if (
			state &&
			(!worst || RANK.indexOf(state.state) > RANK.indexOf(worst.state))
		)
			worst = state;
	}
	return worst;
}

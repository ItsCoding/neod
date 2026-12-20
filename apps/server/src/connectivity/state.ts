import type { InternetState, TargetGroup, TargetState } from "@neo/shared";

// The pure part of the monitor: the state of one target from its probe results, the internet state from the quorum of the
// internet targets, and the outage records those states open and close. Nothing here reads a clock or a database.

export type Outcome = "ok" | "fail" | "off";

/**
 * One target's state. `up` on the first success; `down` after `threshold` failures in a row (it stays `up` until then, and an
 * unknown target stays unknown). `since` of a down target is when its failure streak began, not when the threshold was reached.
 */
export class TargetTracker {
	state: TargetState = "unknown";
	since: number | null = null;
	failures = 0;
	/** When the current run of failures began; null while the last probe succeeded. */
	streakStart: number | null = null;

	constructor(public threshold: number) {}

	/** Returns whether `state` changed. */
	observe(outcome: Outcome, at: number): boolean {
		const before = this.state;
		if (outcome === "off") {
			this.failures = 0;
			this.streakStart = null;
			this.state = "off";
		} else if (outcome === "ok") {
			this.failures = 0;
			this.streakStart = null;
			this.state = "up";
		} else {
			// A target that was `off` and now fails is back in play, not yet known to be down.
			if (this.state === "off") this.state = "unknown";
			this.failures += 1;
			this.streakStart ??= at;
			if (this.failures >= this.threshold) this.state = "down";
		}
		if (this.state !== before)
			this.since = this.state === "down" ? (this.streakStart ?? at) : at;
		return this.state !== before;
	}
}

export interface Member {
	id: string;
	name: string;
	group: TargetGroup;
	state: TargetState;
	streakStart: number | null;
}

export interface InternetEvaluation {
	state: InternetState;
	/** Targets that answer, targets that vote. */
	up: number;
	total: number;
	/** The quorum in force: the setting, but never more than the number of voters. */
	quorum: number;
	/** Where an outage of the internet would begin; null unless the state is down. */
	downSince: number | null;
	downTargets: { id: string; name: string }[];
}

/**
 * Internet is up when `quorum` of the voting targets answer, down when that can no longer happen even if every target that is
 * not known yet answers, unknown otherwise. Targets that are `off` do not vote. The outage begins when the quorum was lost:
 * the start of the failure streak of the target whose failure made the quorum unreachable.
 */
export function evaluateInternet(
	members: readonly Member[],
	quorumSetting: number,
): InternetEvaluation {
	const voters = members.filter(
		(m) => m.group === "internet" && m.state !== "off",
	);
	const total = voters.length;
	const quorum = Math.min(Math.max(1, quorumSetting), Math.max(total, 1));
	const up = voters.filter((m) => m.state === "up").length;
	const downs = voters.filter((m) => m.state === "down");
	const base = {
		up,
		total,
		quorum,
		downSince: null,
		downTargets: [] as { id: string; name: string }[],
	};
	if (total === 0) return { ...base, state: "unknown" };
	if (up >= quorum) return { ...base, state: "up" };
	if (downs.length > total - quorum) {
		const starts = downs.map((m) => m.streakStart ?? 0).sort((a, b) => a - b);
		return {
			...base,
			state: "down",
			// the (total - quorum + 1)th failure streak to begin is the one that took the quorum away
			downSince: starts[total - quorum] ?? starts[starts.length - 1] ?? null,
			downTargets: downs.map((m) => ({ id: m.id, name: m.name })),
		};
	}
	return { ...base, state: "unknown" };
}

/** What is down right now in one scope (`internet`, or a non-internet target), or null when it is not. */
export interface ScopeState {
	scope: string;
	name: string;
	down: { startedAt: number; targets: { id: string; name: string }[] } | null;
}

export function scopesOf(
	members: readonly Member[],
	internet: InternetEvaluation,
): ScopeState[] {
	const scopes: ScopeState[] = [
		{
			scope: "internet",
			name: "Internet",
			down:
				internet.state === "down" && internet.downSince !== null
					? { startedAt: internet.downSince, targets: internet.downTargets }
					: null,
		},
	];
	for (const m of members) {
		if (m.group === "internet") continue;
		scopes.push({
			scope: m.id,
			name: m.name,
			down:
				m.state === "down"
					? {
							startedAt: m.streakStart ?? 0,
							targets: [{ id: m.id, name: m.name }],
						}
					: null,
		});
	}
	return scopes;
}

// ---- outages ----

export interface OpenOutage {
	id: string;
	scope: string;
	startedAt: number;
	/** Every target that was down at some time during the outage, by id. */
	targets: Map<string, string>;
}

export type OutageChange =
	| { type: "opened"; outage: OpenOutage }
	| { type: "grew"; outage: OpenOutage }
	| { type: "closed"; outage: OpenOutage; endedAt: number };

/** The open outages and what a new evaluation of a scope does to them. */
export class OutageBook {
	private readonly open = new Map<string, OpenOutage>();

	constructor(private readonly newId: () => string) {}

	get(scope: string): OpenOutage | undefined {
		return this.open.get(scope);
	}

	openScopes(): OpenOutage[] {
		return [...this.open.values()];
	}

	/** Applies the evaluation of one scope at time `at`. Returns what changed, or null. */
	apply(scope: ScopeState, at: number): OutageChange | null {
		const current = this.open.get(scope.scope);
		if (scope.down && !current) {
			const outage: OpenOutage = {
				id: this.newId(),
				scope: scope.scope,
				startedAt: Math.min(scope.down.startedAt, at),
				targets: new Map(scope.down.targets.map((t) => [t.id, t.name])),
			};
			this.open.set(scope.scope, outage);
			return { type: "opened", outage };
		}
		if (scope.down && current) {
			let grew = false;
			for (const t of scope.down.targets)
				if (current.targets.get(t.id) !== t.name) {
					current.targets.set(t.id, t.name);
					grew = true;
				}
			return grew ? { type: "grew", outage: current } : null;
		}
		if (!scope.down && current) {
			this.open.delete(scope.scope);
			return { type: "closed", outage: current, endedAt: at };
		}
		return null;
	}

	/** A scope that no longer exists (its target was deleted or switched off) ends its outage. */
	drop(scope: string, at: number): OutageChange | null {
		const current = this.open.get(scope);
		if (!current) return null;
		this.open.delete(scope);
		return { type: "closed", outage: current, endedAt: at };
	}
}

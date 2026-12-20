import type { AgentColor } from "@neo/shared";
import type { CrewScan, TaskItem, TeamMember } from "./crew.js";
import type { LiveSession } from "./locate.js";
import type { OtherPane } from "./probe.js";

// What the owner needs to know about a team, folded from the crew scan (files), the probe (the registry of the panes) and the
// plugin's hook events. Pure: no I/O, no timers, `now` is injected. Everything that comes from a file Claude Code wrote is display
// text; nothing here puts a name into a path or a log line.

/** The fields of a hook event the tracker reads; a SpoolEvent passes as it is. */
export interface CrewHookEvent {
	event: string;
	/** Seconds on the machine's clock; the tracker uses its own clock for times (skew-proof). */
	at: number;
	session: string;
	agent?: string;
	teammate?: string;
	task?: string;
}

export type NeedKind =
	"waiting" | "teammate-waiting" | "teammate-idle" | "task-completed";
export interface NeedsYou {
	id: string;
	kind: NeedKind;
	who?: string;
	color?: AgentColor;
	detail?: string;
	agentId?: string;
	/** When the entry first appeared; unchanged while it lasts (the client dismisses by `id@since`). */
	since: number;
}
export type MemberState = "busy" | "idle" | "waiting" | "finished" | "unknown";
export interface CrewMember extends TeamMember {
	state: MemberState;
	waitingFor?: string;
	/** The id of the lane (an agent id, or a teammate's own session id) whose transcript can be opened. */
	lane?: string;
}
export interface CrewState {
	team: { name: string; members: CrewMember[] } | null;
	tasks: TaskItem[];
	needs: NeedsYou[];
}

export const EMPTY_CREW: CrewState = { team: null, tasks: [], needs: [] };
export const CREW_CAPS = {
	members: 32,
	tasks: 100,
	needs: 8,
	detail: 120,
	recentMs: 600_000,
	idleNeedsMs: 600_000,
} as const;

/** Teammate names the activity maps remember at most (names come from spool lines any process of the login user can write). */
const MAX_NAMES = 64;
const byTaskId = (a: TaskItem, b: TaskItem) => {
	const x = Number(a.id);
	const y = Number(b.id);
	const numeric = Number.isFinite(x) && Number.isFinite(y);
	return (
		(numeric && x !== y ? x - y : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
	);
};

export class CrewTracker {
	#sessionId: string;
	#now: () => number;
	#scan: CrewScan | null = null;
	#lead: LiveSession | null = null;
	#others = new Map<string, LiveSession>();
	/** Task id -> status of the previous complete scan (of the list that was shown). */
	#statuses = new Map<
		string,
		{ status: TaskItem["status"]; subject: string; owner?: string }
	>();
	#haveStatuses = false;
	#done = new Map<string, { at: number; subject: string; owner?: string }>();
	/** The list the statuses were read from: a change of list is no change of any task. */
	#listName = "";
	/** Per teammate, in seconds on the MACHINE's clock (a hook event's `at`, a transcript's mtime): idle and busy compare there. */
	#idleSec = new Map<string, number>();
	#activeSec = new Map<string, number>();
	#since = new Map<string, number>();
	#expired = new Set<string>();

	constructor(sessionId: string, now: () => number) {
		this.#sessionId = sessionId.toLowerCase();
		this.#now = now;
	}

	/** Folds a scan; an incomplete scan changes nothing. */
	scan(scan: CrewScan): void {
		if (!scan.complete) return;
		this.#scan = scan;
		const list = this.#listOf(scan);
		const listName = this.#listNameOf(scan);
		const now = this.#now();
		const current = new Map(list.map((t) => [t.id, t]));
		// a task is done when its own list says so: the lists of two teams (or the team that was just created) share ids and
		// mean nothing to each other
		if (this.#haveStatuses && listName === this.#listName) {
			for (const task of list) {
				const before = this.#statuses.get(task.id);
				if (
					task.status === "completed" &&
					before &&
					before.status !== "completed"
				)
					this.#done.set(task.id, {
						at: now,
						subject: task.subject,
						...(task.owner ? { owner: task.owner } : {}),
					});
			}
			// Claude Code removes the task files once every task of a team is completed: a task that was open and is gone with the
			// whole list is done
			if (list.length === 0)
				for (const [id, before] of this.#statuses)
					if (before.status !== "completed" && !this.#done.has(id))
						this.#done.set(id, {
							at: now,
							subject: before.subject,
							...(before.owner ? { owner: before.owner } : {}),
						});
		}
		this.#statuses = new Map(
			[...current].map(([id, t]) => [
				id,
				{
					status: t.status,
					subject: t.subject,
					...(t.owner ? { owner: t.owner } : {}),
				},
			]),
		);
		this.#listName = listName;
		this.#haveStatuses = true;
		// a teammate's transcript that was written to is a teammate at work (the machine's mtime, same clock as the events' `at`)
		for (const mate of scan.mates)
			this.#note(this.#activeSec, mate.name, mate.mtime);
	}

	/** Remembers the newest second per name, with a bound on the names. */
	#note(map: Map<string, number>, name: string, sec: number): void {
		const before = map.get(name);
		if (before !== undefined) map.delete(name);
		map.set(name, Math.max(before ?? 0, sec));
		while (map.size > MAX_NAMES) {
			const oldest = map.keys().next().value;
			if (oldest === undefined) break;
			map.delete(oldest);
		}
	}

	probe(main: LiveSession, others: OtherPane[]): void {
		this.#lead = main;
		this.#others = new Map(others.map((o) => [o.pane, o.session]));
	}

	hook(event: CrewHookEvent): void {
		const now = this.#now();
		const who = event.teammate ?? undefined;
		if (event.event === "TeammateIdle" && who)
			this.#note(this.#idleSec, who, event.at);
		else if (event.event === "TaskCompleted" && event.task) {
			const known = this.#listOf(this.#scan).find((t) => t.id === event.task);
			if (known && !this.#done.has(known.id))
				this.#done.set(known.id, {
					at: now,
					subject: known.subject,
					...(known.owner ? { owner: known.owner } : {}),
				});
		} else if (
			who &&
			(event.event === "PreToolUse" ||
				event.event === "PostToolUse" ||
				event.event === "UserPromptSubmit")
		)
			this.#note(this.#activeSec, who, event.at);
	}

	/** The lead's own team config, when this session leads it. */
	#team(scan: CrewScan | null) {
		const team = scan?.team;
		return team && team.leadSessionId === this.#sessionId ? team : null;
	}

	/** The task list of this session: its team's, else the one under the session id, else the implicit team's. */
	#chosen(scan: CrewScan) {
		const team = this.#team(scan);
		const implicit = `session-${this.#sessionId.split("-")[0]}`;
		return (
			(team ? scan.tasks.find((t) => t.list === team.name) : undefined) ??
			scan.tasks.find((t) => t.list === this.#sessionId) ??
			scan.tasks.find((t) => t.list === implicit)
		);
	}

	#listNameOf(scan: CrewScan): string {
		return (
			this.#chosen(scan)?.list ??
			this.#team(scan)?.name ??
			`session-${this.#sessionId.split("-")[0]}`
		);
	}

	#listOf(scan: CrewScan | null): TaskItem[] {
		if (!scan) return [];
		return [...(this.#chosen(scan)?.items ?? [])]
			.sort(byTaskId)
			.slice(0, CREW_CAPS.tasks);
	}

	#memberState(
		member: TeamMember,
		lane: string | undefined,
		scan: CrewScan,
	): Pick<CrewMember, "state" | "waitingFor"> {
		const live = member.pane ? this.#others.get(member.pane) : undefined;
		if (live && (live.status === "busy" || live.status === "idle"))
			return { state: live.status };
		if (live?.status === "waiting")
			return {
				state: "waiting",
				...(live.waitingFor
					? { waitingFor: live.waitingFor.slice(0, CREW_CAPS.detail) }
					: {}),
			};
		const meta = scan.agents.find((a) => a.agentId === lane)?.meta;
		if (meta?.finished === true) return { state: "finished" };
		const idle = this.#idleSec.get(member.name);
		const active = this.#activeSec.get(member.name);
		if (idle !== undefined && (active === undefined || idle >= active))
			return { state: "idle" };
		if (member.active === true) return { state: "busy" };
		if (member.active === false) return { state: "idle" };
		return { state: "unknown" };
	}

	state(): CrewState {
		const now = this.#now();
		const scan = this.#scan;
		const tasks = this.#listOf(scan);
		const team = this.#team(scan);
		let members: CrewMember[] = [];
		if (scan && team) {
			const seen = new Set<string>();
			const laneOf = (name: string): string | undefined =>
				scan.mates.find((m) => m.name === name && m.teamName === team.name)
					?.sessionId ??
				scan.agents.find(
					(a) => a.meta?.name === name && a.meta?.teamName === team.name,
				)?.agentId;
			const list: TeamMember[] = team.members.filter((m) => !m.lead);
			for (const mate of scan.mates)
				if (
					mate.teamName === team.name &&
					!list.some((m) => m.name === mate.name)
				)
					list.push({ name: mate.name });
			members = list
				.filter((m) => (seen.has(m.name) ? false : (seen.add(m.name), true)))
				.slice(0, CREW_CAPS.members)
				.map((m) => {
					const lane = laneOf(m.name);
					return {
						...m,
						...this.#memberState(m, lane, scan),
						...(lane ? { lane } : {}),
					};
				});
		}
		const needs = this.#needs(now, members);
		return { team: team ? { name: team.name, members } : null, tasks, needs };
	}

	#needs(now: number, members: CrewMember[]): NeedsYou[] {
		const wanted: Omit<NeedsYou, "since">[] = [];
		const lead = this.#lead;
		if (lead?.status === "waiting")
			wanted.push({
				id: "waiting",
				kind: "waiting",
				...(lead.waitingFor
					? { detail: lead.waitingFor.slice(0, CREW_CAPS.detail) }
					: {}),
			});
		const mate = (m: CrewMember) => ({
			who: m.name,
			...(m.color ? { color: m.color } : {}),
			...(m.lane ? { agentId: m.lane } : {}),
		});
		for (const m of members)
			if (m.state === "waiting")
				wanted.push({
					id: `mate-waiting:${m.name}`,
					kind: "teammate-waiting",
					...mate(m),
					...(m.waitingFor ? { detail: m.waitingFor } : {}),
				});
		const present = new Set<string>();
		const leadBusy = lead?.status === "busy";
		for (const m of members) {
			const id = `mate-idle:${m.name}`;
			if (m.state !== "idle" || leadBusy) {
				this.#expired.delete(id);
				continue;
			}
			const first = this.#since.get(id);
			if (first !== undefined && now - first > CREW_CAPS.idleNeedsMs) {
				this.#expired.add(id);
				continue;
			}
			if (this.#expired.has(id)) continue;
			wanted.push({ id, kind: "teammate-idle", ...mate(m) });
		}
		const recent = [...this.#done]
			.filter(([, d]) => now - d.at <= CREW_CAPS.recentMs)
			.sort((a, b) => b[1].at - a[1].at);
		for (const [id, d] of recent) {
			const color = members.find((m) => m.name === d.owner)?.color;
			wanted.push({
				id: `task:${id}`,
				kind: "task-completed",
				detail: d.subject.slice(0, CREW_CAPS.detail),
				...(d.owner ? { who: d.owner } : {}),
				...(color ? { color } : {}),
			});
		}
		// `since` is given to every need that is wanted, also to those the cap cuts: a need that comes back keeps its time (the
		// client dismisses by `id@since`)
		for (const w of wanted) {
			present.add(w.id);
			if (!this.#since.has(w.id)) this.#since.set(w.id, now);
		}
		const out: NeedsYou[] = wanted
			.slice(0, CREW_CAPS.needs)
			.map((w) => ({ ...w, since: this.#since.get(w.id) as number }));
		for (const id of [...this.#since.keys()])
			if (!present.has(id)) this.#since.delete(id);
		return out;
	}
}

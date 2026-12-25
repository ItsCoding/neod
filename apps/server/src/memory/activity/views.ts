import {
	dayIn,
	forecastLimit,
	LIMIT_WINDOW_MS,
	limitDrops,
	limitWindows,
	MEMORY_ENTRIES_MAX,
	MEMORY_HOUR_MS,
	MEMORY_TIMELINE_DEFAULTS,
	type MemoryDays,
	type MemoryDaysRequest,
	type MemoryLimit,
	type MemoryLimits,
	type MemoryLimitWindow,
	type MemorySpend,
	type MemorySpendRequest,
	type MemoryTimeline,
	type MemoryTimelineEntry,
	type MemoryTimelineKind,
	type MemoryTimelineRequest,
	MemoryTimelineSettings,
	type MemoryUsageBy,
	MemoryZone,
} from "@neo/shared";
import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryCommit,
	memoryCount,
	memoryDevice,
	memoryFact,
	memoryNote,
	memorySession,
	memoryUsage,
	setting,
} from "../../db/schema.js";
import { heldBack } from "../facts/permission.js";
import type { Facts } from "../facts/store.js";
import { ofComputers } from "../import/devices.js";
import type {
	Activity,
	ActivityRange,
	StoredCount,
	StoredPrEvent,
	StoredUsage,
} from "./store.js";

// What the timeline and usage screens ask. Instants only: the browser makes days of them in its own time zone. A source the
// owner switched off is in no answer.

const DAY = 24 * MEMORY_HOUR_MS;
const SETTINGS_KEY = "memory.timeline";
const ZONE_KEY = "memory.zone";
const WINDOWS: MemoryLimitWindow[] = ["five_hour", "seven_day", "spend_limit"];
const EVER = { from: 0, to: Number.MAX_SAFE_INTEGER };
const PERIOD_MS = {
	five_hour: 5 * MEMORY_HOUR_MS,
	week: 7 * DAY,
	"30d": 30 * DAY,
};
/** How far back the limit readings are read: the window asked for and some before it. */
const LIMITS_MS = 42 * DAY;

export interface ActivityViews {
	settings(): MemoryTimelineSettings;
	setSettings(next: MemoryTimelineSettings): void;
	/**
	 * `github: false` leaves out everything GitHub told: what a computer may get. `may`: what a computer did counts for a
	 * pull request's state only where this says so.
	 */
	timeline(
		request: MemoryTimelineRequest,
		options?: {
			github?: boolean;
			may?: (project: string, device: string) => boolean;
		},
	): MemoryTimeline;
	/** `back`: 0 the current window of each limit, 1 the one before. */
	limits(back: number): MemoryLimits;
	spend(request: MemorySpendRequest): MemorySpend;
	days(request: MemoryDaysRequest): MemoryDays;
	/** The time zone of the owner's browser, as last told; what neod says by day on its own uses it. */
	zone(): string | undefined;
	rememberZone(zone: string | undefined): void;
}

const sessionKey = (device: string, project: string, session: string) =>
	JSON.stringify([device, project, session]);

/** Merged if it ever was; else closed while the last word on it was "closed". */
function prState(events: StoredPrEvent[]): "open" | "merged" | "closed" {
	let closed = false;
	for (const event of events) {
		if (event.action === "merged") return "merged";
		if (event.action === "closed") closed = true;
		if (event.action === "reopened") closed = false;
	}
	return closed ? "closed" : "open";
}

export function createActivityViews(deps: {
	db: Db;
	activity: Activity;
	/** Without it the timeline shows none. */
	facts?: Pick<Facts, "list">;
	clock: () => number;
}): ActivityViews {
	const { db, activity, facts, clock } = deps;

	function settings(): MemoryTimelineSettings {
		const row = db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTINGS_KEY))
			.get();
		const kept = MemoryTimelineSettings.safeParse(row?.value);
		return kept.success ? kept.data : MEMORY_TIMELINE_DEFAULTS;
	}

	/** Tokens and limits of the computers they are collected from. */
	const collected = <T extends { device: string }>(rows: () => T[]): T[] => {
		const { usage, usageOff } = settings().collect;
		return usage ? rows().filter((row) => !usageOff.includes(row.device)) : [];
	};
	const usageRows = (range: ActivityRange) =>
		collected(() => activity.usage(range));
	const countRows = (range: ActivityRange) =>
		collected(() => activity.counts(range));

	/** When neod got it, where that was more than a day after it happened and is less than a day ago. */
	const lateness = (receivedAt: number, at: number): number | null =>
		receivedAt - at > DAY && clock() - receivedAt < DAY ? receivedAt : null;

	const conversation = (device: string, project: string, session: string) =>
		db
			.select({ id: memorySession.id })
			.from(memorySession)
			.where(
				and(
					eq(memorySession.projectId, project),
					eq(memorySession.externalId, session),
					eq(memorySession.deviceId, device),
				),
			)
			.get()?.id ?? null;

	/** A session stands on each day it is known to have been at work, with that day's tokens. */
	function sessionEntries(
		range: ActivityRange,
		zone: string | undefined,
	): MemoryTimelineEntry[] {
		interface Day {
			first: number;
			last: number;
			tokens: number;
			models: Map<string, number>;
			late: number | null;
		}
		const { dayEnds } = settings();
		const spent = new Map<string, Map<string, Day>>();
		const dayOfSession = (days: Map<string, Day>, at: number) => {
			const day = dayIn(at, zone, dayEnds);
			let have = days.get(day);
			if (!have) {
				have = {
					first: at,
					last: at,
					tokens: 0,
					models: new Map(),
					late: null,
				};
				days.set(day, have);
			}
			have.first = Math.min(have.first, at);
			have.last = Math.max(have.last, at);
			return have;
		};
		for (const row of usageRows(range)) {
			const key = sessionKey(row.device, row.project, row.session);
			let days = spent.get(key);
			if (!days) {
				days = new Map();
				spent.set(key, days);
			}
			const have = dayOfSession(days, row.at);
			const tokens = row.input + row.output + row.cacheWrite;
			have.tokens += tokens;
			have.models.set(row.model, (have.models.get(row.model) ?? 0) + tokens);
			have.late = lateness(row.receivedAt, row.at) ?? have.late;
		}
		const within = (at: number) => at >= range.from && at < range.to;
		return activity.sessions(range).flatMap((session) => {
			const days =
				spent.get(
					sessionKey(session.device, session.project, session.session),
				) ?? new Map<string, Day>();
			// known from its usage alone, and that is not collected
			if (session.id === null && days.size === 0) return [];
			// the days it began and was last heard of count too, reports or not
			if (within(session.startedAt)) dayOfSession(days, session.startedAt);
			if (within(session.lastAt)) dayOfSession(days, session.lastAt);
			// one that only spans the range, and left no mark inside it, did nothing on any of its days
			return [...days.values()].map((day) => ({
				kind: "session" as const,
				at: day.first,
				lastAt: day.last,
				project: session.project,
				device: session.device,
				session: session.id,
				key: session.session,
				title: session.title,
				tokens: day.tokens,
				model: [...day.models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
				late: day.late,
			}));
		});
	}

	const commitEntries = (range: ActivityRange): MemoryTimelineEntry[] =>
		activity.commits(range).map((commit) => ({
			kind: "commit" as const,
			at: commit.at,
			project: commit.project,
			device: commit.device,
			session: commit.session
				? conversation(commit.device, commit.project, commit.session)
				: null,
			key: commit.session,
			sha: commit.sha,
			added: commit.added,
			removed: commit.removed,
			files: commit.files,
			subject: commit.subject,
			branch: commit.branch,
			byClaude: commit.byClaude,
			late: lateness(commit.receivedAt, commit.at),
		}));

	/** What GitHub told of that no computer saw: opened, merged or closed, each on its day. */
	function githubEntries(range: ActivityRange): MemoryTimelineEntry[] {
		// GitHub knows of no computer
		if (range.device !== undefined) return [];
		const told = activity.github.list(range);
		if (told.length === 0) return [];
		const seen = new Set(
			activity
				.prs({ ...EVER, project: range.project })
				.map((e) => JSON.stringify([e.project, e.number, e.action])),
		);
		return told.flatMap((pr) =>
			(
				[
					["created", pr.openedAt, "open"],
					["merged", pr.mergedAt, "merged"],
					["closed", pr.mergedAt === null ? pr.closedAt : null, "closed"],
				] as const
			).flatMap(([action, at, state]) =>
				at === null ||
				at < range.from ||
				at >= range.to ||
				seen.has(JSON.stringify([pr.project, pr.number, action]))
					? []
					: [
							{
								kind: "pr" as const,
								at,
								project: pr.project,
								device: null,
								session: null,
								key: null,
								number: pr.number,
								url: pr.url || null,
								title: pr.title || null,
								state,
								late: null,
							},
						],
			),
		);
	}

	/** `github` false: only the number, the day and what computers saw happen to it. */
	function prEntries(
		range: ActivityRange,
		github: boolean,
		may: (project: string, device: string) => boolean,
	): MemoryTimelineEntry[] {
		const groups = new Map<string, StoredPrEvent[]>();
		for (const event of activity.prs(range)) {
			const key = JSON.stringify([
				event.project,
				event.number,
				event.device,
				event.session,
			]);
			const group = groups.get(key);
			if (group) group.push(event);
			else groups.set(key, [event]);
		}
		if (groups.size === 0) return [];
		// the state is what is known now, not what was known on that day
		const all = new Map<string, StoredPrEvent[]>();
		for (const event of activity.prs({ ...EVER, project: range.project })) {
			if (event.device && !may(event.project, event.device)) continue;
			const key = JSON.stringify([event.project, event.number]);
			const known = all.get(key);
			if (known) known.push(event);
			else all.set(key, [event]);
		}
		return [...groups.values()].map((events) => {
			const first = events[0] as StoredPrEvent;
			return {
				kind: "pr" as const,
				at: first.at,
				project: first.project,
				device: first.device,
				session:
					first.device && first.session
						? conversation(first.device, first.project, first.session)
						: null,
				key: first.session,
				number: first.number,
				url: github ? first.url : null,
				title: github ? first.title : null,
				state:
					(github ? first.state : null) ??
					prState(
						all.get(JSON.stringify([first.project, first.number])) ?? events,
					),
				late: lateness(Math.max(...events.map((e) => e.receivedAt)), first.at),
			};
		});
	}

	const noteEntries = (range: ActivityRange): MemoryTimelineEntry[] =>
		// a note is of no computer
		range.device === undefined
			? activity.notes.list(range).map((note) => ({
					kind: "note" as const,
					at: note.at,
					id: note.id,
					project: note.project,
					text: note.text,
				}))
			: [];

	/** The facts of projects that still hold, at the time each is about. */
	function factEntries(range: ActivityRange): MemoryTimelineEntry[] {
		const entries: MemoryTimelineEntry[] = [];
		let cursor: string | undefined;
		do {
			if (!facts) break;
			const page = facts.list({
				projects: range.project === undefined ? null : [range.project],
				everywhere: false,
				state: "current",
				device: range.device,
				happened: range,
				limit: MEMORY_ENTRIES_MAX,
				cursor,
			});
			for (const fact of page.facts)
				if (fact.project !== null)
					entries.push({
						kind: "fact",
						at: fact.happenedAt,
						id: fact.id,
						project: fact.project,
						factKind: fact.kind,
						level: fact.level,
						text: fact.text,
						...(heldBack(fact) ? { held: true as const } : {}),
					});
			cursor = page.cursor;
		} while (cursor !== undefined && entries.length <= MEMORY_ENTRIES_MAX);
		return entries;
	}

	/** Computers not heard from for a day that were in use in the last week. */
	function silent(only: string | undefined): MemoryTimeline["silent"] {
		const now = clock();
		const lately = now - 7 * DAY;
		return db
			.select({ id: memoryDevice.id, lastSeenAt: memoryDevice.lastSeenAt })
			.from(memoryDevice)
			.where(isNull(memoryDevice.revokedAt))
			.all()
			.flatMap(({ id, lastSeenAt }) => {
				if (only !== undefined && id !== only) return [];
				if (lastSeenAt === null || now - lastSeenAt <= DAY) return [];
				const used =
					db
						.select({ one: sql`1` })
						.from(memorySession)
						.where(
							and(
								eq(memorySession.deviceId, id),
								gte(memorySession.lastAt, lately),
							),
						)
						.get() ??
					db
						.select({ one: sql`1` })
						.from(memoryUsage)
						.where(
							and(eq(memoryUsage.deviceId, id), gte(memoryUsage.at, lately)),
						)
						.get();
				return used ? [{ device: id, since: lastSeenAt }] : [];
			});
	}

	function first(): number | null {
		const oldest = [
			db
				.select({ at: sql<number | null>`min(${memorySession.startedAt})` })
				.from(memorySession)
				.where(ofComputers())
				.get(),
			db
				.select({ at: sql<number | null>`min(${memoryUsage.at})` })
				.from(memoryUsage)
				.get(),
			db
				.select({ at: sql<number | null>`min(${memoryCommit.at})` })
				.from(memoryCommit)
				.get(),
			db
				.select({ at: sql<number | null>`min(${memoryNote.at})` })
				.from(memoryNote)
				.get(),
			db
				.select({ at: sql<number | null>`min(${memoryFact.happenedAt})` })
				.from(memoryFact)
				.where(
					and(isNotNull(memoryFact.projectId), eq(memoryFact.state, "current")),
				)
				.get(),
		].flatMap((row) => (typeof row?.at === "number" ? [row.at] : []));
		return oldest.length > 0 ? Math.min(...oldest) : null;
	}

	function timeline(
		request: MemoryTimelineRequest,
		{
			github = true,
			may = () => true,
		}: Parameters<ActivityViews["timeline"]>[1] = {},
	): MemoryTimeline {
		const { kinds, from, to, project, device } = request;
		const range = { from, to, project, device };
		const { git, prs } = settings().collect;
		const wanted = (kind: MemoryTimelineKind) => !kinds || kinds.includes(kind);
		const entries = [
			...(wanted("session") ? sessionEntries(range, request.zone) : []),
			...(git && wanted("commit") ? commitEntries(range) : []),
			...(prs && wanted("pr")
				? [
						...prEntries(range, github, may),
						...(github ? githubEntries(range) : []),
					]
				: []),
			...(wanted("note") ? noteEntries(range) : []),
			...(wanted("fact") ? factEntries(range) : []),
		].sort((a, b) => b.at - a.at);
		const late = new Map<string, number>();
		for (const entry of entries)
			if ("late" in entry && entry.late !== null && entry.device)
				late.set(entry.device, (late.get(entry.device) ?? 0) + 1);
		return {
			entries: entries.slice(0, MEMORY_ENTRIES_MAX),
			more: entries.length > MEMORY_ENTRIES_MAX,
			late: [...late].map(([id, count]) => ({ device: id, count })),
			lost: activity
				.losses(clock() - 7 * DAY)
				.filter((loss) => device === undefined || loss.device === device),
			silent: silent(device),
			first: first(),
		};
	}

	function limits(back: number): MemoryLimits {
		const now = clock();
		const basis = settings().basis;
		const readings = collected(() => activity.limits(now - LIMITS_MS));
		const known = [...new Set(readings.map((r) => r.account).filter(Boolean))];
		// a reading that does not say whose it is belongs to the only account there is
		const owner = (account: string) =>
			account || (known.length === 1 ? (known[0] as string) : "");
		const accounts = [...new Set(readings.map((r) => owner(r.account)))];
		return {
			accounts: accounts.flatMap((account) => {
				const own = readings.filter((r) => owner(r.account) === account);
				const found = WINDOWS.flatMap((window): MemoryLimit[] => {
					const samples = own.filter((r) => r.window === window);
					const timed = samples.flatMap((r) =>
						r.resetsAt === null ? [] : [{ ...r, resetsAt: r.resetsAt }],
					);
					const groups: (typeof samples)[] =
						timed.length > 0
							? (limitWindows(timed) as (typeof timed)[])
							: samples.length > 0
								? [samples]
								: [];
					const index = groups.length - 1 - back;
					const group = groups[index];
					const last = group?.at(-1);
					if (!group || !last) return [];
					const over = last.resetsAt !== null && last.resetsAt <= now;
					const inWindow = group.flatMap((r) =>
						r.resetsAt === null ? [] : [{ ...r, resetsAt: r.resetsAt }],
					);
					return [
						{
							window,
							percent: back === 0 && over ? null : last.percent,
							resetsAt: last.resetsAt,
							asOf: last.at,
							device: last.device,
							forecast:
								back === 0 && window !== "spend_limit"
									? forecastLimit(inWindow, LIMIT_WINDOW_MS[window], basis, now)
									: null,
							samples: group.map(({ at, percent }) => ({ at, percent })),
							drops: limitDrops(inWindow),
							earlier: index > 0,
						},
					];
				});
				return found.length > 0
					? [{ devices: [...new Set(own.map((r) => r.device))], limits: found }]
					: [];
			}),
		};
	}

	const keyOf = (
		by: MemoryUsageBy,
		row: { device: string; project?: string; model: string },
	) =>
		by === "computer"
			? row.device
			: by === "model"
				? row.model
				: (row.project ?? null);

	/**
	 * What tokens without a price (counts of folders answered No, requests Claude Code gave none for) would have cost, at
	 * the same model's cost per token of the last 30 days. Null where one of the models has none: then no part of a limit
	 * can be told.
	 */
	function estimator(
		unpriced: (StoredCount | StoredUsage)[],
		now: number,
	): ((row: StoredCount | StoredUsage) => number) | null {
		if (unpriced.length === 0) return () => 0;
		const every = (row: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		}) => row.input + row.output + row.cacheRead + row.cacheWrite;
		const paid = new Map<string, { cost: number; tokens: number }>();
		for (const row of usageRows({
			from: now - PERIOD_MS["30d"],
			to: now + 1,
		})) {
			if (row.cost === null) continue;
			const sum = paid.get(row.model) ?? { cost: 0, tokens: 0 };
			sum.cost += row.cost;
			sum.tokens += every(row);
			paid.set(row.model, sum);
		}
		const rate = (model: string) => {
			const sum = paid.get(model);
			return sum && sum.cost > 0 && sum.tokens > 0
				? sum.cost / sum.tokens
				: null;
		};
		return unpriced.every((row) => rate(row.model) !== null)
			? (row) => (rate(row.model) ?? 0) * every(row)
			: null;
	}

	function spend({ period, by, project }: MemorySpendRequest): MemorySpend {
		const now = clock();
		const window =
			period === "five_hour"
				? "five_hour"
				: period === "week"
					? "seven_day"
					: null;
		// with two accounts no percentage is the one these rows belong to
		const { accounts } = window ? limits(0) : { accounts: [] };
		const limit =
			accounts.length === 1
				? accounts[0]?.limits.find((l) => l.window === window)
				: undefined;
		const percent = limit?.percent ?? null;
		const from =
			window && percent !== null && limit?.resetsAt
				? limit.resetsAt - LIMIT_WINDOW_MS[window]
				: now - PERIOD_MS[period];
		const range = { from, to: now + 1 };
		const all = usageRows(range);
		const counted = countRows(range);
		const unpriced = [...all.filter((row) => row.cost === null), ...counted];
		const estimate = estimator(unpriced, now);
		const rows = [
			...(project === undefined
				? all
				: all.filter((row) => row.project === project)),
			// a folder answered No is of no project
			...(project === undefined ? counted : []),
		];
		// the share is of everything the window saw, not of what the filter leaves
		const windowCost =
			all.reduce((n, row) => n + (row.cost ?? 0), 0) +
			unpriced.reduce((n, row) => n + (estimate?.(row) ?? 0), 0);
		const showCost = settings().cost;
		const sums = new Map<
			string | null,
			{
				tokens: number;
				cacheRead: number;
				/** As Claude Code reported it. */
				cost: number | null;
				/** neod's estimate, for the tokens without a price. */
				estimated: number | null;
				unpriced: number;
			}
		>();
		for (const row of rows) {
			const key = keyOf(by, row);
			const sum = sums.get(key) ?? {
				tokens: 0,
				cacheRead: 0,
				cost: null,
				estimated: null,
				unpriced: 0,
			};
			const tokens = row.input + row.output + row.cacheWrite;
			sum.tokens += tokens;
			sum.cacheRead += row.cacheRead;
			if ("cost" in row && row.cost !== null)
				sum.cost = (sum.cost ?? 0) + row.cost;
			else {
				sum.unpriced += tokens;
				if (estimate) sum.estimated = (sum.estimated ?? 0) + estimate(row);
			}
			sums.set(key, sum);
		}
		const found = [...sums].sort(
			([, a], [, b]) => (b.cost ?? -1) - (a.cost ?? -1) || b.tokens - a.tokens,
		);
		const costs = found.flatMap(([, s]) => (s.cost === null ? [] : [s.cost]));
		return {
			from,
			to: now,
			rows: found.map(([key, sum]) => ({
				key,
				tokens: sum.tokens,
				cacheRead: sum.cacheRead,
				costUsd: showCost ? sum.cost : null,
				limitPart:
					percent !== null &&
					estimate &&
					(sum.cost ?? sum.estimated) !== null &&
					windowCost > 0
						? (percent * ((sum.cost ?? 0) + (sum.estimated ?? 0))) / windowCost
						: null,
			})),
			total: {
				tokens: found.reduce((n, [, s]) => n + s.tokens, 0),
				cacheRead: found.reduce((n, [, s]) => n + s.cacheRead, 0),
				costUsd:
					showCost && costs.length > 0
						? costs.reduce((n, c) => n + c, 0)
						: null,
				unpriced:
					showCost && costs.length > 0
						? found.reduce((n, [, s]) => n + s.unpriced, 0)
						: 0,
			},
		};
	}

	/** Before the first report and after the last delivery of any computer nothing is known: not the same as nothing used. */
	function noReport(from: number, to: number): MemoryDays["noReport"] {
		const end = Math.min(to, clock());
		const firsts = [
			db
				.select({ at: sql<number | null>`min(${memoryUsage.at})` })
				.from(memoryUsage)
				.get(),
			db
				.select({ at: sql<number | null>`min(${memoryCount.hour})` })
				.from(memoryCount)
				.get(),
		].flatMap((row) => (typeof row?.at === "number" ? [row.at] : []));
		if (firsts.length === 0) return end > from ? [{ from, to: end }] : [];
		const since = Math.min(...firsts);
		const heard =
			db
				.select({ at: sql<number | null>`max(${memoryDevice.lastSeenAt})` })
				.from(memoryDevice)
				.where(isNull(memoryDevice.revokedAt))
				.get()?.at ?? since;
		return [
			{ from, to: Math.min(since, end) },
			{ from: Math.max(heard, from), to: end },
		].filter((gap) => gap.to > gap.from);
	}

	function days({ from, to, by, project }: MemoryDaysRequest): MemoryDays {
		const range = { from, to, project };
		const sums = new Map<
			string,
			{ at: number; key: string | null; tokens: number }
		>();
		const add = (at: number, key: string | null, tokens: number) => {
			const hour = Math.floor(at / MEMORY_HOUR_MS) * MEMORY_HOUR_MS;
			const id = JSON.stringify([hour, key]);
			const have = sums.get(id);
			if (have) have.tokens += tokens;
			else sums.set(id, { at: hour, key, tokens });
		};
		for (const row of usageRows(range))
			add(row.at, keyOf(by, row), row.input + row.output + row.cacheWrite);
		for (const row of countRows(range))
			add(row.hour, keyOf(by, row), row.input + row.output + row.cacheWrite);
		return {
			rows: [...sums.values()].sort((a, b) => a.at - b.at),
			noReport: noReport(from, to),
		};
	}

	const zone = (): string | undefined =>
		MemoryZone.safeParse(
			db
				.select({ value: setting.value })
				.from(setting)
				.where(eq(setting.key, ZONE_KEY))
				.get()?.value,
		).data;

	return {
		settings,
		setSettings(next) {
			const value = MemoryTimelineSettings.parse(next);
			db.insert(setting)
				.values({ key: SETTINGS_KEY, value, updatedAt: clock() })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt: clock() },
				})
				.run();
		},
		timeline,
		limits,
		spend,
		days,
		zone,
		rememberZone(next) {
			if (next !== undefined && next !== zone())
				db.insert(setting)
					.values({ key: ZONE_KEY, value: next, updatedAt: clock() })
					.onConflictDoUpdate({
						target: setting.key,
						set: { value: next, updatedAt: clock() },
					})
					.run();
		},
	};
}

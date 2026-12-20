import type { TerminalDriver } from "@neo/host";
import {
	type AptPackage,
	type AssistantModel,
	type AttentionItem,
	type ChangelogEstimate,
	type ChangelogGroups,
	type ChangelogGroupView,
	type ChangelogRead,
	type ChangelogReport,
	type ChangelogSchedule,
	type ChangelogStatusView,
	type JobStep,
	type JobView,
	type Machine,
	NeoError,
	type NeoUpdateState,
	type OverviewRow,
} from "@neo/shared";
import {
	costMicros,
	type Usage,
	WEB_SEARCH_PRICE_MICROS,
} from "../assistant/usage.js";
import type { Db } from "../db/open.js";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import type { AnalyzeResult, Analyzer } from "./analyze.js";
import { collectDebian } from "./debian.js";
import { collectReleases, parseGithubSource } from "./github.js";
import { type Group, groupsFromOverview, titleOf } from "./groups.js";
import { type ImageDeps, NO_VERSIONS, resolveImage } from "./images.js";
import {
	type PromptInput,
	type SetupStack,
	SYSTEM_PROMPT,
	userContent,
} from "./prompt.js";
import {
	type ChangelogScheduler,
	createChangelogScheduler,
	nextRun,
	readSchedule,
	writeSchedule,
} from "./schedule.js";
import { COVERING, REPORT_KEEP_MS, type ReportStore } from "./store.js";
import { byteLength } from "./text.js";

/** A collection that an estimate made is kept this long, so that the run that follows does not read everything again. */
const COLLECT_TTL_MS = 10 * 60_000;
const MAX_CACHED = 50;
/** How often the groups are read again for the Home list. */
const REFRESH_MS = 2 * 60_000;
/** The estimate's allowance: output tokens per report, and web searches per report (spec 7.3, plan 3.4). */
export const ESTIMATE_OUTPUT_TOKENS = 1_500;
export const ESTIMATE_SEARCHES = 3;

export interface ChangelogsDeps {
	db: Db;
	clock: () => number;
	store: ReportStore;
	analyzer: Analyzer;
	model: () => AssistantModel;
	usage: Pick<Usage, "sourceMonthMicros">;
	jobs: Pick<JobService, "start" | "activeParams" | "list">;
	/** The Overview's rows: the groups are made from them. */
	overviewRows(): Promise<OverviewRow[]>;
	/** What reaches the host and the VMs. Without `runScript` no changelog of a package can be read. */
	terminal: Pick<TerminalDriver, "runScript">;
	machines(): Machine[];
	/** Absent without Docker: image groups then cannot be read. */
	images?: ImageDeps;
	github?: { fetch?: typeof fetch };
	neoState?: () => Promise<NeoUpdateState>;
	/** The compose file, secret names and values and publishing of the stacks that run an image. */
	stackSetup?: (stacks: string[]) => Promise<SetupStack[]>;
	/** The names of the stacks that run on this host, for a report about the host. */
	hostServices?: () => Promise<string[]>;
	zone: () => string;
	onError?: (what: string, error: unknown) => void;
	/** Timer of the schedule (tests). */
	scheduleTickMs?: number;
	/** False: not yet (the catch-up gate after neo started); the schedule does nothing. Default: always. */
	scheduleGate?: () => boolean;
}

export interface ChangelogRunContext {
	params: { groups: ChangelogGroups };
	runId: string;
	signal: AbortSignal;
	log(line: string): void;
	step(index: number, state: JobStep["state"]): void;
	progress(percent: number | null, message: string): void;
}

export interface Changelogs {
	available(): boolean;
	groups(): Promise<ChangelogGroupView[]>;
	list(): ChangelogReport[];
	get(id: string): ChangelogReport | null;
	estimate(spec: ChangelogGroups): Promise<ChangelogEstimate>;
	/** Starts the job `changelog.run`; CONFLICT while one is going, UNAVAILABLE without a key. */
	runNow(spec: ChangelogGroups): Promise<JobView>;
	/** The body of the job. */
	run(ctx: ChangelogRunContext): Promise<Record<string, unknown>>;
	status(): ChangelogStatusView;
	schedule: {
		get(): ChangelogSchedule;
		set(value: ChangelogSchedule): ChangelogSchedule;
	};
	/** "High-risk changes in waiting updates for <target>" for each target whose report still matches its waiting updates. */
	attention(): AttentionItem[];
	/** Reads the Overview again (for `attention`, which cannot wait). */
	refresh(): Promise<void>;
	start(): void;
	stop(): void;
}

type Collected =
	| {
			kind: "model";
			title: string;
			prompt: PromptInput;
			read: ChangelogRead;
	  }
	| { kind: "no-versions"; title: string; read: ChangelogRead }
	| { kind: "failed"; title: string; reason: string; read: ChangelogRead };

export const usd = (micros: number): string => {
	const dollars = micros / 1_000_000;
	return `$${dollars < 0.1 ? dollars.toFixed(3) : dollars.toFixed(2)}`;
};

const packageLine = (p: AptPackage): string =>
	`${p.name} ${p.from ?? "(new)"} -> ${p.to}${p.security ? " (security)" : ""}`;

const reasonOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error))
		.replace(/\s+/g, " ")
		.slice(0, 200) || "unknown error";

export function createChangelogs(deps: ChangelogsDeps): Changelogs {
	const { store, clock } = deps;
	let snapshot: Group[] = [];
	let refreshTimer: ReturnType<typeof setInterval> | undefined;

	const currentGroups = async (): Promise<Group[]> => {
		const groups = groupsFromOverview(await deps.overviewRows());
		snapshot = groups;
		return groups;
	};

	/** Whether the current update set of a group still needs a report. */
	const pending = (group: Group): boolean => {
		const report = store.byHash(group.kind, group.ref, group.updateHash);
		return !report || !COVERING.includes(report.status);
	};

	function select(
		spec: ChangelogGroups,
		groups: Group[],
	): { picked: { group: Group; force: boolean }[]; missing: string[] } {
		if (spec === "pending")
			return {
				picked: groups
					.filter(pending)
					.map((group) => ({ group, force: false })),
				missing: [],
			};
		const picked: { group: Group; force: boolean }[] = [];
		const missing: string[] = [];
		for (const want of spec) {
			const group = groups.find(
				(g) => g.kind === want.kind && g.ref === want.ref,
			);
			if (!group) missing.push(`${want.kind}:${want.ref}`);
			else if (!picked.some((p) => p.group === group))
				picked.push({ group, force: want.force === true });
		}
		return { picked, missing };
	}

	// ---- collecting ----

	const cache = new Map<string, { at: number; value: Collected }>();
	const cacheKey = (g: Group) => `${g.kind}\0${g.ref}\0${g.updateHash}`;

	async function collect(
		group: Group,
		signal: AbortSignal | undefined,
	): Promise<Collected> {
		const notes: string[] = [];
		const items: PromptInput["items"] = [];
		const readOf = (): ChangelogRead => ({
			items: items.length,
			bytes: items.reduce((n, i) => n + byteLength(i.text), 0),
			notes: notes.slice(0, 20).map((n) => n.slice(0, 300)),
		});
		const base = {
			kind: group.kind,
			name: group.name,
			exposure: group.exposure,
			restarts: [] as PromptInput["restarts"],
			stacks: [] as SetupStack[],
		};

		if (group.packages) {
			let target: string | undefined;
			if (group.kind === "vm") {
				target = deps.machines().find((m) => m.id === group.ref)?.name;
				if (target === undefined)
					return {
						kind: "failed",
						title: titleOf(group),
						reason: "The machine is gone",
						read: readOf(),
					};
			}
			const runScript = deps.terminal.runScript?.bind(deps.terminal);
			if (runScript) {
				const got = await collectDebian({ runScript }, target, group.packages, {
					signal,
				});
				for (const i of got.items)
					items.push({
						source: `${i.name} ${i.from ?? "(new)"} to ${i.to}`,
						text: i.text,
					});
				notes.push(...got.notes);
			} else notes.push("neod has no ssh path to read the changelogs");
			const services =
				group.kind === "host"
					? await deps.hostServices?.().catch(() => [])
					: [];
			const prompt: PromptInput = {
				...base,
				waiting: group.packages.map(packageLine),
				restarts: group.packages
					.filter((p) => p.restarts !== null)
					.map((p) => ({ name: p.name, reason: p.restarts as string })),
				items,
				notes,
				...(services && services.length > 0 ? { services } : {}),
			};
			return { kind: "model", title: titleOf(group), prompt, read: readOf() };
		}

		if (group.image) {
			const image = group.image;
			if (!deps.images)
				return {
					kind: "failed",
					title: group.name,
					reason: "Docker is not available",
					read: readOf(),
				};
			const versions = await resolveImage(deps.images, image);
			if (versions.kind === "unreadable")
				return {
					kind: "failed",
					title: group.name,
					reason: versions.reason,
					read: readOf(),
				};
			if (versions.kind === "no-versions")
				return {
					kind: "no-versions",
					title: `${group.name} (digest only)`,
					read: readOf(),
				};
			const title = `${group.name} ${versions.versionFrom} → ${versions.versionTo}`;
			items.push({
				source: `${group.name} image labels`,
				text: [
					`Image: ${group.name}`,
					`Running version: ${versions.versionFrom}${versions.revisionFrom ? ` (revision ${versions.revisionFrom})` : ""}`,
					`New version: ${versions.versionTo}${versions.revisionTo ? ` (revision ${versions.revisionTo})` : ""}`,
					`Source: ${versions.source ?? "not named"}`,
				].join("\n"),
			});
			const github = parseGithubSource(versions.source);
			if (github) {
				const got = await collectReleases(
					deps.github ?? {},
					github,
					versions.versionFrom,
					versions.versionTo,
					signal,
				);
				if (got.text !== "")
					items.push({
						source: `${github.owner}/${github.repo} releases ${versions.versionFrom} to ${versions.versionTo}`,
						text: got.text,
					});
				notes.push(...got.notes);
			} else
				notes.push(
					"The image names no GitHub source; no release notes were read",
				);
			const stacks = await deps.stackSetup?.(image.usedBy).catch((error) => {
				notes.push(`The compose file could not be read: ${reasonOf(error)}`);
				return [] as SetupStack[];
			});
			const prompt: PromptInput = {
				...base,
				waiting: [
					`${group.name}: ${versions.versionFrom} -> ${versions.versionTo}`,
				],
				stacks: stacks ?? [],
				items,
				notes,
			};
			return { kind: "model", title, prompt, read: readOf() };
		}

		// neo: an upload carries no release notes; what is known is its version and migrations.
		const state = await deps.neoState?.().catch(() => null);
		const pendingUpdate = state?.pending ?? null;
		if (state && pendingUpdate) {
			items.push({
				source: "neod update",
				text: [
					`Running: ${state.runningVersion} (${state.runningMigrations} database migrations)`,
					`Uploaded: ${pendingUpdate.version} (${pendingUpdate.migrations} database migrations, ${pendingUpdate.entries} files)`,
				].join("\n"),
			});
		}
		notes.push(
			"A neod release carries no release notes; only its version and migration count were read",
		);
		return {
			kind: "model",
			title: titleOf(group),
			prompt: {
				...base,
				waiting: [group.neoSummary ?? `neod ${group.name}`],
				items,
				notes,
			},
			read: readOf(),
		};
	}

	async function collectCached(
		group: Group,
		signal: AbortSignal | undefined,
	): Promise<Collected> {
		const key = cacheKey(group);
		const hit = cache.get(key);
		if (hit && clock() - hit.at < COLLECT_TTL_MS) return hit.value;
		const value = await collect(group, signal);
		// A failure may be over by the next look: it is never kept.
		if (value.kind !== "failed") cache.set(key, { at: clock(), value });
		for (const [k, v] of cache)
			if (clock() - v.at >= COLLECT_TTL_MS || cache.size > MAX_CACHED)
				cache.delete(k);
		return value;
	}

	// ---- the estimate ----

	async function estimate(spec: ChangelogGroups): Promise<ChangelogEstimate> {
		const groups = await currentGroups();
		const { picked } = select(spec, groups);
		const model = deps.model();
		let textBytes = 0;
		let withModel = 0;
		let withoutModel = 0;
		for (const { group } of picked) {
			const collected = await collectCached(group, undefined);
			if (collected.kind !== "model") {
				withoutModel += 1;
				continue;
			}
			withModel += 1;
			textBytes +=
				byteLength(userContent(collected.prompt)) + byteLength(SYSTEM_PROMPT);
		}
		const micros =
			costMicros(model, {
				inputTokens: Math.ceil(textBytes / 4),
				outputTokens: ESTIMATE_OUTPUT_TOKENS * withModel,
				cacheWriteTokens: 0,
				cacheReadTokens: 0,
			}) +
			ESTIMATE_SEARCHES * withModel * WEB_SEARCH_PRICE_MICROS;
		return {
			groups: picked.length,
			withoutModel,
			textBytes,
			micros,
			model,
			searches: ESTIMATE_SEARCHES * withModel,
		};
	}

	// ---- the run ----

	async function finishGroup(
		group: Group,
		collected: Collected,
		runId: string,
		ctx: ChangelogRunContext,
	): Promise<ChangelogReport> {
		const base = {
			targetKind: group.kind,
			targetRef: group.ref,
			title: collected.title,
			updateHash: group.updateHash,
			breaking: [] as string[],
			actions: [] as string[],
			sources: [] as { url: string; note: string }[],
			read: collected.read,
			model: null as string | null,
			inputTokens: 0,
			outputTokens: 0,
			webSearches: 0,
			webFetches: 0,
			costMicros: 0,
			createdAt: clock(),
			jobId: runId,
		};
		if (collected.kind === "no-versions") {
			ctx.log(NO_VERSIONS);
			return store.put({
				...base,
				status: "no-versions",
				risk: "unknown",
				summary: NO_VERSIONS,
			});
		}
		if (collected.kind === "failed") {
			ctx.log(`Could not read: ${collected.reason}`);
			return store.put({
				...base,
				status: "failed",
				risk: "unknown",
				summary: collected.reason,
			});
		}
		ctx.log(
			`Read ${collected.read.items} text${collected.read.items === 1 ? "" : "s"}, ${Math.ceil(collected.read.bytes / 1024)} KB`,
		);
		for (const note of collected.read.notes) ctx.log(`Note: ${note}`);
		let result: AnalyzeResult;
		try {
			result = await deps.analyzer.analyze(collected.prompt, {
				signal: ctx.signal,
				runId,
				log: ctx.log,
			});
		} catch (error) {
			if (ctx.signal.aborted) throw error;
			// No key, or an unplanned failure: this group has no report; the run goes on with the next.
			if (error instanceof NeoError && error.code === "UNAVAILABLE")
				throw error;
			deps.onError?.("changelog analysis", error);
			ctx.log(`The model call failed: ${reasonOf(error)}`);
			return store.put({
				...base,
				status: "failed",
				risk: "unknown",
				summary: "The model call failed",
			});
		}
		ctx.log(
			`${result.model}: ${result.inputTokens} in, ${result.outputTokens} out, ${result.webSearches} search${result.webSearches === 1 ? "" : "es"}, ${result.webFetches} fetch${result.webFetches === 1 ? "" : "es"}, ${usd(result.costMicros)}`,
		);
		const spent = {
			model: result.model,
			inputTokens: result.inputTokens,
			outputTokens: result.outputTokens,
			webSearches: result.webSearches,
			webFetches: result.webFetches,
			costMicros: result.costMicros,
		};
		if (result.status === "ok" && result.report) {
			ctx.log(`Risk: ${result.report.risk}`);
			return store.put({
				...base,
				...spent,
				status: "ok",
				risk: result.report.risk,
				summary: result.report.summary,
				breaking: result.report.breaking,
				actions: result.report.actions,
				sources: result.report.sources,
			});
		}
		ctx.log(`No report: ${result.reason ?? "unknown"}`);
		return store.put({
			...base,
			...spent,
			status: result.status === "failed" ? "failed" : "incomplete",
			risk: "unknown",
			summary: result.reason ?? "The model did not send a report",
		});
	}

	async function run(ctx: ChangelogRunContext) {
		if (!deps.analyzer.available())
			throw new NeoError("UNAVAILABLE", "Set up the Assistant's API key");
		ctx.step(0, "running");
		ctx.progress(null, "Finding the groups");
		const groups = await currentGroups();
		const { picked, missing } = select(ctx.params.groups, groups);
		for (const m of missing)
			ctx.log(`Skipped ${m}: it has no waiting updates any more`);
		ctx.log(
			picked.length === 0
				? "Nothing to read: every group has a report"
				: `${picked.length} group${picked.length === 1 ? "" : "s"} to read`,
		);
		ctx.step(0, "done");
		ctx.step(1, "running");
		const ids: string[] = [];
		let micros = 0;
		const outcome = { ok: 0, incomplete: 0, failed: 0, none: 0 };
		for (const [i, { group, force }] of picked.entries()) {
			if (ctx.signal.aborted) throw new NeoError("CONFLICT", "cancelled");
			// A report made since the list was read (a run that overlapped) is kept, unless this one is forced.
			if (!force && !pending(group)) {
				ctx.log(`${titleOf(group)}: a report exists already`);
				continue;
			}
			ctx.progress(
				Math.round((i / picked.length) * 100),
				`Reading ${titleOf(group)} (${i + 1} of ${picked.length})`,
			);
			ctx.log(`== ${titleOf(group)} ==`);
			let collected: Collected;
			try {
				if (force) cache.delete(cacheKey(group));
				collected = await collectCached(group, ctx.signal);
			} catch (error) {
				if (ctx.signal.aborted) throw error;
				collected = {
					kind: "failed",
					title: titleOf(group),
					reason: `couldn't read the changelogs: ${reasonOf(error)}`,
					read: { items: 0, bytes: 0, notes: [] },
				};
			}
			const report = await finishGroup(group, collected, ctx.runId, ctx);
			ids.push(report.id);
			micros += report.costMicros;
			if (report.status === "ok") outcome.ok += 1;
			else if (report.status === "incomplete") outcome.incomplete += 1;
			else if (report.status === "failed") outcome.failed += 1;
			else outcome.none += 1;
		}
		ctx.step(1, "done");
		ctx.step(2, "running");
		const pruned = store.prune(clock() - REPORT_KEEP_MS);
		if (pruned > 0)
			ctx.log(
				`Removed ${pruned} report${pruned === 1 ? "" : "s"} older than 180 days`,
			);
		ctx.log(
			`Done: ${ids.length} report${ids.length === 1 ? "" : "s"}, ${usd(micros)} in all`,
		);
		ctx.step(2, "done");
		ctx.progress(100, "Done");
		await currentGroups().catch(() => undefined);
		return { reports: ids, costMicros: micros, ...outcome };
	}

	// ---- start, status, schedule ----

	const running = (): { jobId: string } | null => {
		const job = deps.jobs
			.list({ kind: "changelog.run" })
			.find((j) => !isFinal(j.state));
		return job ? { jobId: job.id } : null;
	};

	async function runNow(spec: ChangelogGroups): Promise<JobView> {
		if (!deps.analyzer.available())
			throw new NeoError("UNAVAILABLE", "Set up the Assistant's API key");
		if (deps.jobs.activeParams("changelog.run").length > 0)
			throw new NeoError("CONFLICT", "A changelog run is already going");
		const job = await deps.jobs.start("changelog.run", { groups: spec });
		return job;
	}

	const scheduler: ChangelogScheduler = createChangelogScheduler({
		db: deps.db,
		clock,
		zone: deps.zone,
		// Every group without a report; with no key nothing is spent and the planned time is let go.
		start: async () => {
			if (!deps.analyzer.available()) {
				deps.onError?.(
					"the scheduled changelog run was skipped",
					new Error("no Anthropic key is set"),
				);
				return;
			}
			await runNow("pending");
		},
		...(deps.scheduleTickMs !== undefined
			? { intervalMs: deps.scheduleTickMs }
			: {}),
		...(deps.scheduleGate ? { gate: deps.scheduleGate } : {}),
	});

	return {
		available: () => deps.analyzer.available(),
		async groups() {
			const groups = await currentGroups();
			return groups.map((g) => {
				const report = store.byHash(g.kind, g.ref, g.updateHash);
				return {
					kind: g.kind,
					ref: g.ref,
					name: g.name,
					title: titleOf(g),
					updateHash: g.updateHash,
					current: report
						? {
								id: report.id,
								risk: report.risk,
								status: report.status,
								createdAt: report.createdAt,
							}
						: null,
				};
			});
		},
		list: () => store.list(),
		get: (id) => store.get(id),
		estimate,
		runNow,
		run,
		status() {
			const schedule = readSchedule(deps.db);
			return {
				keyAvailable: deps.analyzer.available(),
				model: deps.model(),
				schedule,
				nextRunAt: nextRun(schedule, clock(), deps.zone()),
				running: running(),
				monthMicros: deps.usage.sourceMonthMicros("maintenance"),
			};
		},
		schedule: {
			get: () => readSchedule(deps.db),
			set: (value) => writeSchedule(deps.db, value, clock(), deps.zone()),
		},
		attention() {
			const items: AttentionItem[] = [];
			for (const g of snapshot) {
				const report = store.byHash(g.kind, g.ref, g.updateHash);
				if (!report || report.status !== "ok" || report.risk !== "high")
					continue;
				items.push({
					id: `maintenance-changelog:${g.kind}:${g.ref}`.slice(0, 200),
					level: "warn",
					title: `High-risk changes in waiting updates for ${g.name}`.slice(
						0,
						300,
					),
					detail: report.summary.slice(0, 500),
					href: "/maintenance/changelogs",
				});
			}
			return items;
		},
		async refresh() {
			await currentGroups();
		},
		start() {
			void currentGroups().catch((error) =>
				deps.onError?.("changelog groups", error),
			);
			try {
				store.prune(clock() - REPORT_KEEP_MS);
			} catch (error) {
				deps.onError?.("changelog prune", error);
			}
			scheduler.start();
			// What is waiting changes when updates are installed: the Home list must not keep an old warning.
			if (!refreshTimer) {
				refreshTimer = setInterval(
					() =>
						void currentGroups().catch((error) =>
							deps.onError?.("changelog groups", error),
						),
					REFRESH_MS,
				);
				refreshTimer.unref?.();
			}
		},
		stop() {
			scheduler.stop();
			if (refreshTimer) clearInterval(refreshTimer);
			refreshTimer = undefined;
		},
	};
}

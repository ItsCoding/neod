import { randomUUID } from "node:crypto";
import {
	type AttentionItem,
	type AutoUpdateDefaults,
	type AutoUpdateItemsView,
	type AutoUpdateItemView,
	type AutoUpdateKind,
	type AutoUpdateOutcome,
	type AutoUpdateOverrides,
	type AutoUpdateRunDetail,
	type AutoUpdateRunView,
	type EffectiveSettings,
	NeoError,
	type RunsInput,
	resolveSettings,
	type SafetyRef,
	type SetItemInput,
	VM_AUTO_SUDO_HASH,
	type VmSudoCheckResult,
	type VmSudoInfo,
	vmSudoersSnippet,
} from "@neo/shared";
import type { JobContext } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";
import { autoUpdateAttention, underKernelHold } from "./attention.js";
import type { InventoryEntry } from "./inventory.js";
import { type RunRecorder, RunRecorderImpl } from "./recorder.js";
import { computeDue } from "./schedule.js";
import type { AutoUpdateStore, ItemRow, RunRow } from "./store.js";
import type { VmSudoCheck } from "./vm-sudo.js";

export type { RunRecorder } from "./recorder.js";

const TICK_MS = 60_000;
const MAX_SUMMARY = 300;
const LAUNCH_GRACE_MS = 60_000;
const INTERRUPTED = "Interrupted: neod restarted during the run";

export interface PipelineResult {
	outcome: AutoUpdateOutcome;
	summary: string;
	level?: "warn" | "error";
	/** The item is held with this reason. */
	hold?: string;
	rebootWaiting?: boolean;
	/** For a run closed by `settleOpenRun`: the safety reference the run keeps instead of the recorded one (null: none). */
	safety?: SafetyRef | null;
	/**
	 * The run is not finished: the host reboots, neo stops with it, and the pipeline's `settleOpenRun` closes the run at the next
	 * start. Nothing is written to the run, and its running steps stay running.
	 */
	leaveOpen?: boolean;
}

export interface PipelineContext {
	item: ItemRow;
	settings: EffectiveSettings;
	runId: string;
	rec: RunRecorder;
	signal: AbortSignal;
}

export type Pipeline = (ctx: PipelineContext) => Promise<PipelineResult>;

export interface PipelineOptions {
	/** Whether a run may start now for this item (stack busy, apt run going, neo-update running): a reason, or null. */
	blocked?: (item: ItemRow) => Promise<string | null>;
	/** Why `auto` may not be set on this item now (AU2: the VM sudo check), or null. */
	autoPrecondition?: (item: ItemRow) => string | null;
	/**
	 * Closes a run that is still open although its job is over. `null`: the default (interrupted). `"wait"`: not yet, the run
	 * stays open (a reboot that is under way). `live` is false at neo's start, true at a tick: the host that was rebooted has
	 * a new neo at its start, a tick that sees the run open means neo did not stop.
	 */
	settleOpenRun?: (
		run: RunRow,
		ctx: { live: boolean },
	) => Promise<PipelineResult | null | "wait">;
}

export interface AutoUpdateDeps {
	store: AutoUpdateStore;
	jobs: {
		start(
			kind: "autoupdate.run",
			params: { itemId: string; runId: string },
		): Promise<{ id: string }>;
		get(id: string): { state: Parameters<typeof isFinal>[0] } | null;
	};
	clock: () => number;
	zone: () => string;
	/** The state lock is configured: Home says "reboot waiting, unlock after it" with a Reboot button. Absent: the item as it was. */
	stateLocked?: () => boolean;
	/** The host must not reboot by itself because of `/boot`: nothing of a host run asks for a reboot then. */
	kernelHeld?: () => boolean;
	/** False: not yet (the catch-up gate after neo started); a tick starts nothing. Default: always. */
	gate?: () => boolean;
	inventory: () => Promise<InventoryEntry[]>;
	/**
	 * Kinds whose source cannot be read now (libvirt was not reachable at neo's start, so the machine list is empty because it
	 * is unknown). Their stored items stay as they are, with the settings, holds and history; an item goes only when its
	 * source answers and does not list it.
	 */
	unknownKinds?: () => AutoUpdateKind[];
	audit: (actor: string | undefined, action: string, target: string) => void;
	onError: (what: string, e: unknown) => void;
	tickMs?: number;
	/** The one-time move of the old image policy and security switch (`migrateLegacy`), run by `start()`. */
	legacy?: () => Promise<unknown>;
	/** The VMs: the ssh account the sudoers rules are for, and the check of those rules. `ref` is the machine id of the item. */
	vm?: {
		user(ref: string): string | null;
		check(ref: string): Promise<VmSudoCheck>;
	};
}

interface Registered {
	pipeline: Pipeline;
	options: PipelineOptions;
}

const cut = (text: string): string => text.slice(0, MAX_SUMMARY);

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** The overrides without the fields that are null or absent (those follow the defaults). */
function stripped(o: AutoUpdateOverrides): AutoUpdateOverrides {
	return Object.fromEntries(
		Object.entries(o).filter(([, v]) => v !== null && v !== undefined),
	) as AutoUpdateOverrides;
}

/** Fields that mean nothing for a kind are refused instead of being stored and ignored. */
function checkFields(kind: AutoUpdateKind, o: AutoUpdateOverrides): void {
	if (o.hostScope != null && kind !== "host")
		throw new NeoError("INVALID", "The update scope is only for the host");
	if (o.backupMounts != null && kind !== "stack")
		throw new NeoError("INVALID", "Backup mounts are only for stacks");
}

/**
 * Updates items by itself on a schedule (spec 3.2). Every minute it looks for items in `auto` mode that are due and runs
 * them one at a time through the `autoupdate.run` job; the per-kind pipelines do the work.
 */
export class AutoUpdateService {
	private readonly pipelines = new Map<AutoUpdateKind, Registered>();
	/** What the last inventory said about each item (the stored row has neither). */
	private readonly facts = new Map<
		string,
		{ git: boolean; waiting: number | null }
	>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private pass: Promise<void> | null = null;
	private stopped = false;
	/**
	 * The runs whose pipeline is working in this process now. A cancel flips the job row at once while the pipeline goes on
	 * (starts the machines again, ends the backup), so the row is not proof that the run is over: such a run is closed by its
	 * own `execute`, never by a tick, and it keeps the one-run-at-a-time rule until the pipeline really ends.
	 */
	private readonly executing = new Set<string>();

	constructor(private readonly d: AutoUpdateDeps) {}

	registerPipeline(
		kind: AutoUpdateKind,
		pipeline: Pipeline,
		options: PipelineOptions = {},
	): void {
		this.pipelines.set(kind, { pipeline, options });
	}

	hasPipeline(kind: AutoUpdateKind): boolean {
		return this.pipelines.has(kind);
	}

	async start(): Promise<void> {
		this.stopped = false;
		await this.settleOpen();
		// The old settings move once, before the first tick can run anything; a failure is tried again at the next start.
		try {
			await this.d.legacy?.();
		} catch (error) {
			this.d.onError("the legacy auto-update settings were not moved", error);
		}
		// neod can be closed while this still settles: its start does not wait for a Docker that does not answer
		if (this.timer || this.stopped) return;
		this.timer = setInterval(() => void this.tick(), this.d.tickMs ?? TICK_MS);
		this.timer.unref?.();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Runs that were open when the last process ended: their job is over, so the run is too. */
	private async settleOpen(live = false): Promise<void> {
		for (const run of this.d.store.openRuns()) {
			try {
				if (this.executing.has(run.id)) continue;
				const job = run.jobId ? this.d.jobs.get(run.jobId) : null;
				if (job && !isFinal(job.state)) continue;
				// A run that was started a moment ago and has no job yet is being launched, not left over.
				if (
					live &&
					!run.jobId &&
					this.d.clock() - run.startedAt < LAUNCH_GRACE_MS
				)
					continue;
				const item = this.d.store.item(run.itemId);
				const settle = item
					? this.pipelines.get(item.kind as AutoUpdateKind)?.options
							.settleOpenRun
					: undefined;
				const result = settle ? await settle(run, { live }) : null;
				if (result === "wait") continue;
				this.d.store.finishRun(run.id, {
					outcome: result?.outcome ?? "failed",
					summary: cut(result?.summary ?? INTERRUPTED),
					held: run.held,
					safety:
						result?.safety !== undefined ? result.safety : (run.safety ?? null),
					level: result ? (result.level ?? null) : "warn",
					rebootWaiting: result?.rebootWaiting ?? false,
				});
				if (result?.hold && item) this.d.store.hold(item.id, result.hold);
			} catch (error) {
				this.d.onError("settling an auto-update run failed", error);
			}
		}
	}

	// ---- the tick ----

	/** One pass. Overlapping calls share it. */
	tick(): Promise<void> {
		if (this.pass) return this.pass;
		// The catch-up gate (after neo started): nothing starts before its time.
		if (this.d.gate && !this.d.gate()) return Promise.resolve();
		this.pass = this.runTick()
			.catch((error) => this.d.onError("the auto-update tick failed", error))
			.finally(() => {
				this.pass = null;
			});
		return this.pass;
	}

	private async runTick(): Promise<void> {
		// One run at a time, across all items. A run that is still open although its job is over (the run could not be
		// finished, or a host run was left open and the reboot never came) is settled here, or it would block every tick until
		// the next start of neo.
		if (this.d.store.openRuns().length > 0) {
			await this.settleOpen(true);
			if (this.d.store.openRuns().length > 0) return;
		}
		const rows = await this.sync();
		const defaults = this.d.store.defaults();
		const now = this.d.clock();
		const zone = this.d.zone();
		const due: { item: ItemRow; dueSlot: number }[] = [];
		for (const item of rows) {
			const settings = this.settingsOf(item, defaults);
			if (!this.pipelines.has(item.kind as AutoUpdateKind)) continue;
			if (settings.mode !== "auto" || item.holdReason !== null) continue;
			const r = computeDue({
				schedule: settings.schedule,
				windowMinutes: settings.windowMinutes,
				lastRunAt: item.lastRunAt,
				now,
				zone,
			});
			if (item.nextDue !== r.nextSlot)
				this.d.store.setNextDue(item.id, r.nextSlot);
			if (r.dueSlot !== null) due.push({ item, dueSlot: r.dueSlot });
		}
		due.sort(
			(a, b) => a.dueSlot - b.dueSlot || a.item.name.localeCompare(b.item.name),
		);
		for (const { item } of due) {
			const blocked = await this.pipelines
				.get(item.kind as AutoUpdateKind)
				?.options.blocked?.(item);
			if (blocked) continue;
			await this.launch(item);
			return;
		}
	}

	private async launch(item: ItemRow): Promise<void> {
		const runId = randomUUID();
		this.d.store.startRun(item.id, runId, null);
		try {
			const job = await this.d.jobs.start("autoupdate.run", {
				itemId: item.id,
				runId,
			});
			this.d.store.updateRun(runId, { jobId: job.id });
		} catch (error) {
			this.d.store.finishRun(runId, {
				outcome: "failed",
				summary: cut(messageOf(error)),
				held: [],
				safety: null,
				level: "warn",
				rebootWaiting: false,
			});
			this.d.onError("an auto-update run could not start", error);
		}
	}

	/** Called by the `autoupdate.run` job. */
	async execute(
		itemId: string,
		runId: string,
		ctx: JobContext<unknown>,
	): Promise<PipelineResult> {
		this.executing.add(runId);
		try {
			return await this.executeRun(itemId, runId, ctx);
		} finally {
			this.executing.delete(runId);
		}
	}

	private async executeRun(
		itemId: string,
		runId: string,
		ctx: JobContext<unknown>,
	): Promise<PipelineResult> {
		const item = this.d.store.item(itemId);
		if (!item) throw new NeoError("NOT_FOUND", "No such item");
		const registered = this.pipelines.get(item.kind as AutoUpdateKind);
		const rec = new RunRecorderImpl(this.d.store, runId, this.d.clock, ctx);
		let result: PipelineResult;
		try {
			if (!registered)
				throw new NeoError("UNAVAILABLE", "Nothing updates this kind yet");
			result = await registered.pipeline({
				item,
				settings: this.settingsOf(item, this.d.store.defaults()),
				runId,
				rec,
				signal: ctx.signal,
			});
		} catch (error) {
			result = {
				outcome: "failed",
				summary: cut(messageOf(error)),
				level: "warn",
			};
		}
		if (result.leaveOpen) {
			// The steps, the held parts and the safety reference are in the row already; the next start settles the run.
			return result;
		}
		rec.close();
		const kept = rec.result();
		this.d.store.finishRun(runId, {
			outcome: result.outcome,
			summary: result.summary,
			held: kept.held,
			safety: kept.safety,
			level: result.level ?? null,
			rebootWaiting: result.rebootWaiting ?? false,
		});
		if (result.hold) this.d.store.hold(item.id, result.hold);
		this.d.store.prune(item.id);
		return result;
	}

	// ---- items and settings ----

	/** Brings the stored items in line with the inventory. A failing inventory leaves them as they are. */
	private async sync(): Promise<ItemRow[]> {
		let inventory: InventoryEntry[];
		try {
			inventory = await this.d.inventory();
		} catch (error) {
			this.d.onError("the auto-update inventory failed", error);
			return this.d.store.items();
		}
		const keep = new Set<string>();
		for (const entry of inventory) {
			const row = this.d.store.upsertItem(entry.kind, entry.ref, entry.name);
			keep.add(row.id);
			this.facts.set(row.id, { git: entry.git, waiting: entry.waiting });
		}
		const unknown = new Set<string>(this.d.unknownKinds?.() ?? []);
		for (const row of this.d.store.items())
			if (!keep.has(row.id) && !unknown.has(row.kind)) {
				this.d.store.removeItem(row.id);
				this.facts.delete(row.id);
			}
		return this.d.store.items();
	}

	private settingsOf(
		item: ItemRow,
		defaults: AutoUpdateDefaults,
		overrides: AutoUpdateOverrides = item.overrides,
	): EffectiveSettings {
		const kind = item.kind as AutoUpdateKind;
		return resolveSettings(kind, defaults, overrides, {
			git: this.facts.get(item.id)?.git ?? false,
			autoSupported: this.pipelines.has(kind),
		});
	}

	/** Why `auto` cannot be set on the item with these overrides now, or null. */
	private autoRefusal(
		item: ItemRow,
		overrides: AutoUpdateOverrides,
	): string | null {
		const asked = this.settingsOf(item, this.d.store.defaults(), {
			...overrides,
			mode: "auto",
		});
		return (
			asked.clamp ??
			this.pipelines
				.get(item.kind as AutoUpdateKind)
				?.options.autoPrecondition?.(item) ??
			null
		);
	}

	private itemView(
		item: ItemRow,
		defaults: AutoUpdateDefaults,
	): AutoUpdateItemView {
		const stored = item.lastRunId ? this.d.store.run(item.lastRunId) : null;
		const last =
			stored && item.kind === "host" && this.d.kernelHeld?.()
				? underKernelHold(stored)
				: stored;
		return {
			id: item.id,
			kind: item.kind as AutoUpdateKind,
			ref: item.ref,
			name: item.name,
			git: this.facts.get(item.id)?.git ?? false,
			overrides: item.overrides,
			effective: this.settingsOf(item, defaults),
			hold:
				item.holdReason !== null
					? { reason: item.holdReason, at: item.heldAt ?? 0 }
					: null,
			waiting: this.facts.get(item.id)?.waiting ?? null,
			nextDue: item.nextDue,
			last: last
				? {
						runId: last.id,
						at: last.startedAt,
						outcome: last.outcome as AutoUpdateOutcome | null,
						summary: last.summary,
					}
				: null,
			sudoCheck: item.sudoCheck ?? null,
			autoBlocked: this.autoRefusal(item, item.overrides),
		};
	}

	defaults(): AutoUpdateDefaults {
		return this.d.store.defaults();
	}

	setDefaults(
		next: AutoUpdateDefaults,
		actor: string | undefined,
	): AutoUpdateDefaults {
		this.d.store.setDefaults(next);
		this.d.audit(actor, "autoupdate.defaults", "defaults");
		return this.d.store.defaults();
	}

	async items(): Promise<AutoUpdateItemsView> {
		const rows = await this.sync();
		const defaults = this.d.store.defaults();
		return {
			defaults,
			items: rows
				.map((r) => this.itemView(r, defaults))
				.sort(
					(a, b) =>
						a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name),
				),
		};
	}

	/** The kind and name of one stored item, without the inventory sync that `items()` runs. */
	itemRef(itemId: string): { kind: AutoUpdateKind; name: string } {
		const item = this.d.store.item(itemId);
		if (!item) throw new NeoError("NOT_FOUND", "No such item");
		return { kind: item.kind as AutoUpdateKind, name: item.name };
	}

	async setItem(
		input: SetItemInput,
		actor: string | undefined,
	): Promise<AutoUpdateItemView> {
		const item = this.d.store.item(input.itemId);
		if (!item) throw new NeoError("NOT_FOUND", "No such item");
		const overrides = stripped(input.overrides);
		checkFields(item.kind as AutoUpdateKind, overrides);
		if (overrides.mode === "auto") {
			const refusal = this.autoRefusal(item, overrides);
			if (refusal) throw new NeoError("INVALID", refusal);
		}
		this.d.store.setOverrides(item.id, overrides);
		this.d.audit(
			actor,
			`autoupdate.item ${overrides.mode ?? "inherit"} ${Object.keys(overrides).join(",") || "none"}`,
			item.name,
		);
		return this.itemView(
			this.d.store.item(item.id) as ItemRow,
			this.d.store.defaults(),
		);
	}

	// ---- VM sudo ----

	private vmItem(itemId: string): { item: ItemRow; user: string } {
		const item = this.d.store.item(itemId);
		if (!item) throw new NeoError("NOT_FOUND", "No such item");
		if (item.kind !== "vm")
			throw new NeoError("INVALID", "Only a VM has sudo rules to set up");
		const user = this.d.vm?.user(item.ref) ?? null;
		if (!user)
			throw new NeoError(
				"UNAVAILABLE",
				`${item.name} has no ssh account for neod yet; set up terminal access for it first`,
			);
		return { item, user };
	}

	/** The account neo logs in as, the sudoers text for it, and what the last check said. */
	async vmSudo(itemId: string): Promise<VmSudoInfo> {
		const { item, user } = this.vmItem(itemId);
		const check = item.sudoCheck;
		return {
			user,
			snippet: vmSudoersSnippet(user),
			check: check
				? {
						at: check.at,
						// a check made for other command lines (an older neo) proves nothing for these
						ok: check.ok && check.hash === VM_AUTO_SUDO_HASH,
						detail:
							check.hash === VM_AUTO_SUDO_HASH
								? check.detail
								: "The command lines changed with a neod update: put the new text in place and check again",
						...(check.broad !== undefined && check.hash === VM_AUTO_SUDO_HASH
							? { broad: check.broad }
							: {}),
					}
				: null,
		};
	}

	/** Asks the VM whether sudo accepts the exact command lines, and keeps the answer with the hash of the lines. */
	async checkVmSudo(
		itemId: string,
		actor: string | undefined,
	): Promise<VmSudoCheckResult> {
		const { item } = this.vmItem(itemId);
		const result = await (this.d.vm as NonNullable<AutoUpdateDeps["vm"]>).check(
			item.ref,
		);
		this.d.store.setSudoCheck(item.id, {
			at: this.d.clock(),
			ok: result.ok,
			hash: VM_AUTO_SUDO_HASH,
			detail: result.detail,
			...(result.broad !== undefined ? { broad: result.broad } : {}),
		});
		this.d.audit(
			actor,
			`autoupdate.vm-sudo-check ${result.ok ? "ok" : "failed"}`,
			item.name,
		);
		return result;
	}

	releaseHold(itemId: string, actor: string | undefined): void {
		const item = this.d.store.item(itemId);
		if (!item) throw new NeoError("NOT_FOUND", "No such item");
		this.d.store.release(itemId);
		this.d.audit(actor, "autoupdate.release", item.name);
	}

	// ---- runs ----

	/** `held`: the kernel holds reboots. It is read from `/boot`: once for a whole list. */
	private runView(stored: RunRow, held: boolean): AutoUpdateRunView {
		const item = this.d.store.item(stored.itemId);
		const r = item?.kind === "host" && held ? underKernelHold(stored) : stored;
		return {
			id: r.id,
			itemId: r.itemId,
			itemName: item?.name ?? "",
			kind: (item?.kind ?? "stack") as AutoUpdateKind,
			jobId: r.jobId,
			startedAt: r.startedAt,
			finishedAt: r.finishedAt,
			outcome: r.outcome as AutoUpdateOutcome | null,
			summary: r.summary,
			level: r.level as "warn" | "error" | null,
			held: r.held,
			safety: r.safety ?? null,
			rebootWaiting: r.rebootWaiting,
			seen: r.seen,
		};
	}

	runs(input: RunsInput): AutoUpdateRunView[] {
		const held = this.d.kernelHeld?.() ?? false;
		return this.d.store
			.runs({
				...(input.itemId ? { itemId: input.itemId } : {}),
				limit: input.limit,
			})
			.map((r) => this.runView(r, held));
	}

	run(id: string): AutoUpdateRunDetail {
		const r = this.d.store.run(id);
		if (!r) throw new NeoError("NOT_FOUND", "No such run");
		const held = this.d.kernelHeld?.() ?? false;
		return { ...this.runView(r, held), steps: r.steps };
	}

	markSeen(runId: string): void {
		this.d.store.markSeen(runId);
	}

	/** Home's attention items for the runs, the held items and the reboots that wait. */
	attention(): AttentionItem[] {
		return autoUpdateAttention(this.d.store, {
			stateLocked: this.d.stateLocked?.() ?? false,
			kernelHeld: this.d.kernelHeld?.() ?? false,
		});
	}
}

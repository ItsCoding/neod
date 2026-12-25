import { randomBytes } from "node:crypto";
import { release, uptime } from "node:os";
import type { HelperClient } from "@neo/host";
import {
	APT_CHECK_MAX_AGE_MS,
	type AptCheckResult,
	type AptRun,
	type AptRunDetail,
	type AptRunKind,
	type AptRunState,
	type AptStatusView,
	type AptUnit,
	type AptUnitView,
	type KernelHold,
	kernelHoldText,
	kernelReleaseOf,
	kernelsBeside,
	NeoError,
	parseKernelLines,
	type RebootImpact,
	SECURITY_KERNEL_HELD,
	SECURITY_KERNEL_HOW,
	SECURITY_KERNEL_WAITS,
	securityKernelNote,
} from "@neo/shared";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { aptRun } from "../../db/schema.js";
import { type AptFiles, lastUnattendedRun, realAptFiles } from "./files.js";
import { cutText, parseCheckLog, summaryOfCheck } from "./parse.js";

const KEEP_RUNS = 200;
const MAX_LOG_CHARS = 256 * 1024;
/** A check older than this is not a basis for an upgrade (and for the acknowledgement of workload packages). */
export const CHECK_MAX_AGE_MS = APT_CHECK_MAX_AGE_MS;
/** The package cache is rewritten while the check runs, shortly before the check ends. */
const LISTS_SLACK_MS = 2_000;
const CHECK_MIN_GAP_MS = 30_000;
const POLL_MS = 2000;

/** Which of the units a run of this kind lives in. */
const UNIT_OF: Record<AptRunKind, AptUnit> = {
	check: "check",
	upgrade: "upgrade",
	"security-on": "security-on",
	"security-off": "security-off",
	"upgrade-list": "upgrade-list",
	needrestart: "needrestart",
	"restart-services": "restart-services",
};

/** The Home line of each reason for a kernel hold. */
const HOLD_ITEM: Record<KernelHold["why"], string> = {
	"not-used": "apt-old-kernel",
	incomplete: "apt-kernel-incomplete",
	unreadable: "apt-boot-unreadable",
};

type Row = typeof aptRun.$inferSelect;

export interface AptServiceDeps {
	db: Db;
	helper: Pick<HelperClient, "call" | "available">;
	clock: () => number;
	files?: AptFiles;
	/** What the reboot dialog lists: the running machines and the number of running containers. */
	impact?: () => Promise<RebootImpact>;
	/**
	 * Why a reboot must not happen now (a preboot host whose unlock environment is incomplete), or null. Asked before the helper is, so a
	 * refusal costs nothing. Absent: a reboot is never held back here.
	 */
	rebootGuard?: () => Promise<string | null>;
	/** What the reboot dialog adds to the impact (a preboot host: the system then waits for the password). */
	rebootNotes?: () => Promise<string[]>;
	onError?: (what: string, error: unknown) => void;
	/** Called after a host upgrade succeeded (Maintenance scans the host again). */
	onUpgraded?: () => void;
	/** A reason no package may be upgraded now (a hardware check runs on this box), or null. Looking for updates is not held. */
	startBlocked?: () => string | null;
	pollMs?: number;
	/** How often `waitRun` looks at a run (default 2 s). */
	waitPollMs?: number;
	/** Seconds since the host booted (default: `os.uptime`). */
	uptimeSeconds?: () => number;
	newId?: () => string;
}

const viewOfRow = (row: Row): AptRun => ({
	id: row.id,
	kind: row.kind as AptRunKind,
	state: row.state as AptRunState,
	startedAt: row.startedAt,
	endedAt: row.endedAt,
	exitStatus: row.exitStatus,
	actor: row.actor,
	summary: row.summary,
});

/**
 * Apt updates (Settings > Updates): starts the fixed units through the helper, keeps their history, parses the list of a
 * check, and settles a run whose unit ended (also one that ended while neo was down). One run at a time: the helper refuses
 * a second one, and this service refuses first so the refusal has a good message.
 */
export class AptService {
	private readonly files: AptFiles;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private syncing: Promise<void> | null = null;
	private stopped = false;

	constructor(private readonly o: AptServiceDeps) {
		this.files = o.files ?? realAptFiles();
	}

	/** At startup: settles rows that were running and watches the ones that still are. */
	async start(): Promise<void> {
		this.stopped = false;
		await this.sync().catch((error) =>
			this.o.onError?.("the apt runs could not be settled", error),
		);
		this.schedule();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private newId(): string {
		return this.o.newId?.() ?? randomBytes(8).toString("hex");
	}

	private running(): Row | undefined {
		return this.o.db
			.select()
			.from(aptRun)
			.where(eq(aptRun.state, "running"))
			.orderBy(desc(aptRun.startedAt))
			.get();
	}

	private lastRow(kind: AptRunKind, state?: AptRunState): Row | undefined {
		return this.o.db
			.select()
			.from(aptRun)
			.orderBy(desc(aptRun.startedAt))
			.all()
			.find(
				(r) => r.kind === kind && (state === undefined || r.state === state),
			);
	}

	private schedule(): void {
		if (this.stopped || this.timer) return;
		if (!this.running()) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.sync()
				.catch((error) =>
					this.o.onError?.("an apt run could not be read", error),
				)
				.finally(() => this.schedule());
		}, this.o.pollMs ?? POLL_MS);
		this.timer.unref?.();
	}

	/** Reads the units once and settles every row that was running. Overlapping calls share one run. */
	sync(): Promise<void> {
		if (this.syncing) return this.syncing;
		this.syncing = this.doSync().finally(() => {
			this.syncing = null;
		});
		return this.syncing;
	}

	private async doSync(): Promise<void> {
		const open = this.o.db
			.select()
			.from(aptRun)
			.where(eq(aptRun.state, "running"))
			.all();
		if (open.length === 0) return;
		const { units } = await this.o.helper.call("apt.status", {});
		for (const row of open)
			await this.settle(row, units[UNIT_OF[row.kind as AptRunKind]]);
	}

	/** Whether the unit's current run is the one this row started. */
	private sameRun(row: Row, view: AptUnitView): boolean {
		if (row.invocation) return view.invocation === row.invocation;
		return view.startedAt !== null && view.startedAt >= row.startedAt - 10_000;
	}

	private async settle(row: Row, view: AptUnitView): Promise<void> {
		const now = this.o.clock();
		if (!this.sameRun(row, view) || view.state === "idle") {
			// The unit was started again by something else, or systemd forgot it (a reboot): nothing can tell how it ended.
			this.finish(row, {
				state: "interrupted",
				endedAt: now,
				summary: "Interrupted: the host restarted or the run was replaced",
			});
			return;
		}
		if (view.state === "running") return;
		const ok = view.state === "succeeded";
		let log = "";
		try {
			log = (
				await this.o.helper.call("apt.log", {
					unit: UNIT_OF[row.kind as AptRunKind],
				})
			).text;
		} catch (error) {
			this.o.onError?.("the log of an apt run could not be read", error);
		}
		log = log.slice(-MAX_LOG_CHARS);
		let summary = "";
		let result: AptCheckResult | null = null;
		if (row.kind === "check" && ok) {
			try {
				const parsed = parseCheckLog(log);
				result = { checkedAt: view.endedAt ?? now, ...parsed };
				summary = summaryOfCheck(parsed);
			} catch (error) {
				this.finish(row, {
					state: "failed",
					endedAt: view.endedAt ?? now,
					exitStatus: view.exitStatus,
					summary:
						error instanceof Error
							? error.message.slice(0, 200)
							: "The check could not be read",
					log,
				});
				return;
			}
		} else
			summary = ok
				? this.okSummary(row.kind as AptRunKind, log)
				: this.failSummary(view, log);
		this.finish(row, {
			state: ok ? "succeeded" : "failed",
			endedAt: view.endedAt ?? now,
			exitStatus: view.exitStatus,
			summary,
			log,
			result,
		});
		if (ok && row.kind === "upgrade") this.afterUpgrade();
		// A package-list upgrade belongs to an auto-update run, which looks at the host again itself.
		if (ok && row.kind === "upgrade-list") this.notifyUpgraded();
	}

	private okSummary(kind: AptRunKind, log: string): string {
		if (kind === "security-on") return "Automatic security updates are on";
		if (kind === "security-off") return "Automatic security updates are off";
		if (kind === "needrestart") return "Looked for services to restart";
		// `needrestart -r a` restarts what its own rules allow and leaves the rest: the caller asks again to see what is left
		if (kind === "restart-services")
			return "needrestart ran; it restarts only what its rules allow";
		// The security kernel comes after the list (neo-kernel-begin): its counts are not the list's.
		const [list = "", kernelPart = ""] = log.split(/^neo-kernel-begin$/m);
		const kernels = parseKernelLines(kernelPart).installed;
		const kernel =
			kernels.length > 0
				? `the security kernel ${kernels.map((k) => kernelReleaseOf(k.image)).join(", ")} installed`
				: null;
		// The package-list script simulates (more than once when it holds packages back) and then runs: the last count is the run's.
		const m = [...list.matchAll(/^(\d+) upgraded, (\d+) newly installed/gm)].at(
			-1,
		);
		if (/^neo-nothing-installed$/m.test(list) || (!m && kernelPart !== ""))
			return kernel
				? `T${kernel.slice(1)}`.slice(0, 200)
				: "Nothing was installed";
		const back = new Set(
			[...list.matchAll(/^neo-held-back: (\S+) /gm)].map((x) => x[1]),
		).size;
		return m
			? `${m[1]} package${m[1] === "1" ? "" : "s"} upgraded${back > 0 ? `, ${back} held back` : ""}${kernel ? `, ${kernel}` : ""}`.slice(
					0,
					200,
				)
			: "Upgrade finished";
	}

	private failSummary(view: AptUnitView, log: string): string {
		const err = log
			.split("\n")
			.reverse()
			.find((l) => /^(E:|W:|dpkg:|Err:|neo-refused:)/.test(l));
		const text = err
			? err.trim()
			: `The run failed${view.exitStatus === null ? "" : ` (exit status ${view.exitStatus})`}`;
		return text.slice(0, 200);
	}

	/** After an upgrade the list of the last check is out of date: look again (best effort). */
	private afterUpgrade(): void {
		this.notifyUpgraded();
		this.start_check(null, true).catch((error) =>
			this.o.onError?.("the check after an upgrade did not start", error),
		);
	}

	private notifyUpgraded(): void {
		try {
			this.o.onUpgraded?.();
		} catch (error) {
			this.o.onError?.("the hook after an upgrade", error);
		}
	}

	private finish(
		row: Row,
		patch: {
			state: AptRunState;
			endedAt: number;
			exitStatus?: number | null;
			summary: string;
			log?: string;
			result?: AptCheckResult | null;
		},
	): void {
		this.o.db
			.update(aptRun)
			.set({
				state: patch.state,
				endedAt: patch.endedAt,
				exitStatus: patch.exitStatus ?? null,
				// `AptRun.summary` takes 200: one longer row would fail the whole history
				summary: cutText(patch.summary, 200),
				...(patch.log !== undefined ? { log: patch.log } : {}),
				...(patch.result ? { result: patch.result } : {}),
			})
			.where(eq(aptRun.id, row.id))
			.run();
	}

	private async begin(
		kind: AptRunKind,
		actor: string | null,
		startUnit: () => Promise<{ invocation: string | null }>,
	): Promise<AptRun> {
		await this.sync();
		const busy = this.running();
		if (busy)
			throw new NeoError("CONFLICT", "An update run is already in progress");
		if (kind === "upgrade" || kind === "upgrade-list") {
			const blocked = this.o.startBlocked?.();
			if (blocked) throw new NeoError("CONFLICT", blocked);
		}
		const started = await startUnit();
		const now = this.o.clock();
		const row: Row = {
			id: this.newId(),
			kind,
			invocation: started.invocation,
			state: "running",
			startedAt: now,
			endedAt: null,
			exitStatus: null,
			actor,
			summary: "",
			result: null,
			log: "",
		};
		this.o.db.insert(aptRun).values(row).run();
		this.prune();
		this.schedule();
		return viewOfRow(row);
	}

	private prune(): void {
		const rows = this.o.db
			.select({ id: aptRun.id })
			.from(aptRun)
			.orderBy(desc(aptRun.startedAt))
			.all();
		for (const old of rows.slice(KEEP_RUNS))
			this.o.db.delete(aptRun).where(eq(aptRun.id, old.id)).run();
	}

	private lastCheck(): { at: number; result: AptCheckResult } | null {
		const row = this.lastRow("check", "succeeded");
		const result = row?.result as AptCheckResult | null | undefined;
		return row && result ? { at: result.checkedAt, result } : null;
	}

	/** How many packages the last successful check listed, or null when there was none. */
	waiting(): number | null {
		const check = this.lastCheck();
		if (!check) return null;
		// a security kernel is only kept back by `upgrade`: it is in none of the packages
		const { packages, kernels } = check.result;
		return packages.length + kernelsBeside(packages, kernels).length;
	}

	// ---- operations ----

	async status(): Promise<AptStatusView> {
		const available = await this.o.helper.available().catch(() => false);
		if (available)
			await this.sync().catch((e) => this.o.onError?.("apt status", e));
		const running = this.running();
		const check = this.lastCheck();
		const lastCheckRow = this.lastRow("check");
		const failedAfter =
			lastCheckRow &&
			(lastCheckRow.state === "failed" ||
				lastCheckRow.state === "interrupted") &&
			(!check || lastCheckRow.startedAt > check.at)
				? lastCheckRow.summary
				: null;
		return {
			available,
			running: running
				? {
						id: running.id,
						kind: running.kind as AptRunKind,
						startedAt: running.startedAt,
					}
				: null,
			lastCheck: check?.result ?? null,
			lastCheckError: failedAfter,
			reboot: this.files.rebootRequired(),
			kernelHold: this.kernelHold(),
			securityUpdates: {
				...this.files.securityState(),
				installed: this.files.unattendedInstalled(),
				lastRun: lastUnattendedRun(this.files.unattendedLog()),
			},
		};
	}

	/** `apt-get update` and the list of upgradable packages. At most one every 30 seconds. */
	check(actor: string | null): Promise<AptRun> {
		return this.start_check(actor, false);
	}

	private async start_check(
		actor: string | null,
		internal: boolean,
	): Promise<AptRun> {
		const last = this.lastRow("check");
		if (!internal && last && this.o.clock() - last.startedAt < CHECK_MIN_GAP_MS)
			throw new NeoError(
				"CONFLICT",
				"A check ran a moment ago; wait half a minute",
			);
		return this.begin("check", actor, () =>
			this.o.helper.call("apt.check", {}),
		);
	}

	/**
	 * Upgrades what the last check listed. The check must be recent, and packages that restart workloads need the owner's
	 * acknowledgement (the web asks for it; the server insists).
	 */
	async upgrade(
		actor: string | null,
		input: { acknowledgeWorkloads: boolean },
	): Promise<AptRun> {
		const check = this.lastCheck();
		if (!check || this.o.clock() - check.at > CHECK_MAX_AGE_MS)
			throw new NeoError(
				"INVALID",
				"Check for updates first: the list is missing or old",
			);
		if (check.result.packages.length === 0)
			throw new NeoError("INVALID", "There is nothing to upgrade");
		// apt-daily (and unattended-upgrades) refresh the lists on their own; the upgrade installs what the lists say NOW, so
		// the list the owner saw (and acknowledged) must still be the current one. The check's own refresh is a little older
		// than its end, hence the slack.
		const listsAt = this.files.listsChangedAt();
		if (listsAt !== null && listsAt > check.at + LISTS_SLACK_MS)
			throw new NeoError(
				"CONFLICT",
				"The package lists changed since the check; check again",
			);
		const workloads = check.result.packages.filter((p) => p.restarts !== null);
		if (workloads.length > 0 && !input.acknowledgeWorkloads)
			throw new NeoError(
				"INVALID",
				`These packages can restart what runs on this host and need your acknowledgement: ${workloads
					.map((p) => p.name)
					.join(", ")
					.slice(0, 150)}`,
			);
		return this.begin("upgrade", actor, () =>
			this.o.helper.call("apt.upgrade", { mode: "apply" }),
		);
	}

	// ---- for auto-update (the host pipeline) ----

	/** Whether an apt run is going now. */
	busy(): boolean {
		return this.running() !== undefined;
	}

	/** The reboot flag of the host (`/run/reboot-required` and its package list). */
	rebootRequired(): { required: boolean; packages: string[] } {
		return this.files.rebootRequired();
	}

	/** The boot id of the host (a new one at every boot), or null when it cannot be read. */
	bootId(): string | null {
		return this.files.bootId?.() ?? null;
	}

	/** `uname -r` of the running kernel. */
	kernelRelease(): string {
		return this.files.kernelRelease?.() ?? release();
	}

	/** When the host booted, in the service's clock: now minus the uptime. */
	bootedAt(): number {
		return this.o.clock() - (this.o.uptimeSeconds ?? uptime)() * 1000;
	}

	/**
	 * Why the host must not reboot by itself because of what is in `/boot`, or null. A newer kernel was there before this start
	 * and does not run (the last start did not use it: a reboot could start it again, and it may be the one that does not come
	 * up), or it has no initramfs, or `/boot` cannot be read. A kernel installed since the start has not had its chance yet.
	 */
	kernelHold(): KernelHold | null {
		const kernel = this.files.newerKernel?.() ?? null;
		if (!kernel) return null;
		if (kernel === "unreadable")
			return { why: "unreadable", running: this.kernelRelease(), newest: null };
		const { running, newest } = kernel;
		if (!kernel.complete) return { why: "incomplete", running, newest };
		return kernel.installedAt >= this.bootedAt()
			? null
			: { why: "not-used", running, newest };
	}

	/**
	 * Waits until the run is no longer running and answers it. It gives up after `timeoutMs` (the unit goes on) or when the
	 * signal is aborted.
	 */
	async waitRun(
		id: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<AptRun> {
		const deadline = Date.now() + timeoutMs;
		const poll = this.o.waitPollMs ?? POLL_MS;
		for (;;) {
			if (signal.aborted) throw new NeoError("UNAVAILABLE", "Cancelled");
			await this.sync().catch((error) =>
				this.o.onError?.("an apt run could not be read", error),
			);
			const row = this.o.db
				.select()
				.from(aptRun)
				.where(eq(aptRun.id, id))
				.get();
			if (!row) throw new NeoError("NOT_FOUND", "No such run");
			if (row.state !== "running") return viewOfRow(row);
			const left = deadline - Date.now();
			if (left <= 0)
				throw new NeoError("UNAVAILABLE", "The apt run did not finish in time");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(done, Math.min(poll, left));
				function done() {
					clearTimeout(timer);
					signal.removeEventListener("abort", done);
					resolve();
				}
				signal.addEventListener("abort", done, { once: true });
			});
		}
	}

	/**
	 * `apt-get update` and the list of upgradable packages, and waits for them. Not held back by the half-minute rule of the
	 * manual check. A failed check is an error with apt's words.
	 */
	async checkAndWait(
		actor: string | null,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<AptCheckResult> {
		const started = await this.start_check(actor, true);
		const done = await this.waitRun(started.id, timeoutMs, signal);
		const check = this.lastCheck();
		if (done.state !== "succeeded" || !check)
			throw new NeoError(
				"UNAVAILABLE",
				done.summary || "The check for updates failed",
			);
		return check.result;
	}

	/**
	 * Upgrades exactly these packages: the helper installs them with `apt-get install --only-upgrade` and refuses any removal,
	 * new package or package outside the list. Same rules as `upgrade` for the check (recent, and the lists unchanged); the
	 * names must be in that check. The acknowledgement of workload packages is the caller's business (auto-update's classes).
	 * `securityKernel` also lets the root side install a waiting Debian security kernel (the list may then be empty).
	 */
	async upgradeList(
		actor: string | null,
		packages: string[],
		{ securityKernel = false }: { securityKernel?: boolean } = {},
	): Promise<AptRun> {
		const check = this.lastCheck();
		if (!check || this.o.clock() - check.at > CHECK_MAX_AGE_MS)
			throw new NeoError(
				"INVALID",
				"Check for updates first: the list is missing or old",
			);
		if (packages.length === 0 && !securityKernel)
			throw new NeoError("INVALID", "There is nothing to upgrade");
		const known = new Set(check.result.packages.map((p) => p.name));
		const unknown = packages.find((name) => !known.has(name));
		if (unknown !== undefined)
			throw new NeoError(
				"INVALID",
				`${unknown.slice(0, 60)} is not in the last check`,
			);
		const listsAt = this.files.listsChangedAt();
		if (listsAt !== null && listsAt > check.at + LISTS_SLACK_MS)
			throw new NeoError(
				"CONFLICT",
				"The package lists changed since the check; check again",
			);
		return this.begin("upgrade-list", actor, () =>
			this.o.helper.call("apt.upgrade.list", {
				packages,
				...(securityKernel ? { securityKernel } : {}),
			}),
		);
	}

	/** Asks needrestart what a restart would touch, waits and answers its log (`parseNeedrestart` reads it). */
	async needrestartList(
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<string> {
		const started = await this.begin("needrestart", null, () =>
			this.o.helper.call("apt.needrestart.list", {}),
		);
		const done = await this.waitRun(started.id, timeoutMs, signal);
		if (done.state !== "succeeded")
			throw new NeoError(
				"UNAVAILABLE",
				done.summary || "needrestart could not be asked",
			);
		return (await this.run(started.id)).log;
	}

	/** Restarts what needrestart lists (the caller waits with `waitRun`). */
	restartServices(actor: string | null): Promise<AptRun> {
		return this.begin("restart-services", actor, () =>
			this.o.helper.call("apt.needrestart.restart", {}),
		);
	}

	setSecurityUpdates(actor: string | null, enabled: boolean): Promise<AptRun> {
		return this.begin(enabled ? "security-on" : "security-off", actor, () =>
			this.o.helper.call("apt.security.set", { enabled }),
		);
	}

	/** Asks the helper to reboot the host. Refused while an apt run is going. The caller audits before this is called. */
	async reboot(): Promise<void> {
		const held = await this.o.rebootGuard?.();
		if (held) throw new NeoError("CONFLICT", held);
		await this.sync();
		if (this.running())
			throw new NeoError(
				"CONFLICT",
				"An update run is in progress; wait for it to end",
			);
		await this.o.helper.call("system.reboot", {});
	}

	async rebootImpact(): Promise<RebootImpact> {
		const impact = this.o.impact
			? await this.o.impact()
			: { machines: [], containers: 0 };
		const notes = (await this.o.rebootNotes?.()) ?? [];
		return notes.length > 0 ? { ...impact, notes } : impact;
	}

	runs(limit = 50): AptRun[] {
		return this.o.db
			.select()
			.from(aptRun)
			.orderBy(desc(aptRun.startedAt))
			.limit(Math.min(Math.max(limit, 1), KEEP_RUNS))
			.all()
			.map(viewOfRow);
	}

	/** One run with its log. The log of a run that is still going is read from the unit now (the row keeps it once it ended). */
	async run(id: string): Promise<AptRunDetail> {
		const row = this.o.db.select().from(aptRun).where(eq(aptRun.id, id)).get();
		if (!row) throw new NeoError("NOT_FOUND", "No such run");
		let log = row.log;
		if (row.state === "running")
			try {
				log = (
					await this.o.helper.call("apt.log", {
						unit: UNIT_OF[row.kind as AptRunKind],
					})
				).text;
			} catch {
				// the log is a convenience while it runs
			}
		return { ...viewOfRow(row), log };
	}

	/** Attention items for Home: a reboot is waiting, security updates are waiting. */
	attention(): {
		id: string;
		level: "warn";
		title: string;
		detail: string;
		href: string;
	}[] {
		const items: {
			id: string;
			level: "warn";
			title: string;
			detail: string;
			href: string;
		}[] = [];
		const reboot = this.files.rebootRequired();
		const hold = this.kernelHold();
		const kernel = this.files.newerKernel?.() ?? null;
		// While a reboot would be wrong (or cannot be judged) nothing here asks for one, whatever else wants it.
		if (hold)
			items.push({
				id: HOLD_ITEM[hold.why],
				level: "warn",
				...kernelHoldText(hold),
				href: "/settings/updates",
			});
		else if (reboot.required)
			items.push({
				id: "apt-reboot-required",
				level: "warn",
				title: "A reboot is waiting",
				detail: `Updates were installed that take effect after a reboot${reboot.packages.length > 0 ? ` (${reboot.packages.slice(0, 3).join(", ")})` : ""}. Running machines and containers stop during it.`,
				href: "/settings/updates",
			});
		else if (kernel && kernel !== "unreadable")
			// a complete kernel installed since the start: it waits for its first reboot
			items.push({
				id: "apt-reboot-required",
				level: "warn",
				title: "A reboot is waiting",
				detail: `Kernel ${kernel.newest} is installed; this computer still runs ${kernel.running}. The new one starts after a reboot.`,
				href: "/settings/updates",
			});
		const check = this.lastCheck();
		const security =
			check?.result.packages.filter((p) => p.security).length ?? 0;
		const securityKernel = check
			? securityKernelNote(check.result.packages, check.result.kernels)
			: null;
		if (
			check &&
			this.o.clock() - check.at <= 7 * 86_400_000 &&
			(security > 0 || securityKernel)
		) {
			const count = `${security} security update${security === 1 ? "" : "s"} waiting`;
			// A held one is told with the script's sentence alone. Else Maintenance's Install button keeps a new kernel back,
			// so the line says how this one gets in.
			const held = check.result.kernels?.find((k) => k.held !== null)?.held;
			const kernelTitle = held ? SECURITY_KERNEL_HELD : SECURITY_KERNEL_WAITS;
			const how = held ?? SECURITY_KERNEL_HOW;
			// a kernel updated in place is one of the packages, and auto-update may well leave that one
			const inPlace = check.result.kernels?.some((k) =>
				check.result?.packages.some((p) => p.name === k.meta),
			);
			const packages = inPlace
				? "Install them in Maintenance."
				: "Install them in Maintenance, or let auto-update install them (Maintenance > Auto-update).";
			items.push({
				id: "apt-security-updates",
				level: "warn",
				title: securityKernel
					? security > 0
						? `${count} · ${kernelTitle}`
						: `A${kernelTitle.slice(1)}`
					: count,
				detail: securityKernel
					? security > 0
						? `${packages} ${how}`
						: how
					: packages,
				href: "/maintenance",
			});
		}
		return items;
	}
}

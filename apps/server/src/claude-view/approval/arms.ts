import { isServerTarget, NeoError } from "@neo/shared";
import { probeSession, type RunScript } from "../probe.js";
import type { Timers } from "../service.js";
import { ARM_SCRIPT } from "./arm-script.js";
import { type ArmScope, projectRootOf } from "./policy.js";

// neo's own record of which Claude sessions the owner switched "Answer dialogs from neo" on for. The record is
// in memory and is what decides: the arm file on the machine only spares the hook a round trip, and any process of the login user
// can create such a file, so a request for a session without a record here gets no card. A restart of neo forgets
// every record, and the next arm of a machine clears the files a former neo left (the script syncs to exactly the armed ids).

/** What this module needs of the event hub: hold a machine's link open and say whether it carries. */
export interface ApproveLinkPort {
	acquire(target: string): () => void;
	transport(target: string): "socket" | "spool" | "off";
	/** Whether the plugin on the machine is neo's installed one (the decision hook only exists in the current version); null: not known yet. */
	pluginTrusted?(target: string): boolean | null;
}

export interface ArmRecord {
	terminalId: string;
	/** `host` or the machine's name. */
	target: string;
	/** The Claude session the arm follows now; null while the pane runs none. */
	claudeSession: string | null;
	/** The project folder of that session, null when it has no usable one (then nothing is "inside"). */
	root: string | null;
	scope: ArmScope;
	armedAt: number;
	expiresAt: number;
	/** Hosts the owner allowed a WebFetch to in this Claude session. */
	knownHosts: Set<string>;
}

export const ARM_LIMITS = {
	/** How long an answer stays on: until switched off, the terminal session ends or 24 hours pass. */
	lifetimeMs: 24 * 3_600_000,
	probeMs: 30_000,
	perTarget: 64,
} as const;

export interface ArmPlan {
	target: string;
	terminalId: string;
	claudeSession: string;
	root: string | null;
}

/** What the owner calls a target in a refusal. */
const kindOf = (target: string) =>
	isServerTarget(target) ? "server" : "machine";

/** `off`: the target takes no answers from neod any more (a saved server's switch, its removal or a new way there). */
export type DisarmReason = "owner" | "expired" | "ended" | "off";

export interface ApprovalArmsDeps {
	run: RunScript;
	/** The `target` option of the driver for neo's target name: undefined for the host. */
	driverTarget(target: string): string | undefined;
	link: ApproveLinkPort;
	clock: () => number;
	timers: Timers;
	terminalEnded(terminalId: string): boolean;
	onChange(terminalId: string): void;
	onAudit(
		action: string,
		terminalId: string,
		detail: Record<string, unknown>,
	): void;
	/** A record ended (the service ends the requests it still holds for it). */
	onDisarm?(terminalId: string, reason: DisarmReason): void;
	/** The record follows another Claude session now (or none): `from` is the one it left. */
	onMove?(terminalId: string, from: string | null): void;
}

export class ApprovalArms {
	readonly #deps: ApprovalArmsDeps;
	readonly #records = new Map<string, ArmRecord>();
	readonly #links = new Map<string, () => void>();
	readonly #chains = new Map<string, Promise<unknown>>();
	/** The link state each armed session was last told about (the view says when dialogs would only appear in the terminal). */
	readonly #socketSeen = new Map<string, "ready" | "down">();
	#timer: unknown = null;
	#ticking: Promise<void> | null = null;
	#stopped = false;

	constructor(deps: ApprovalArmsDeps) {
		this.#deps = deps;
	}

	/** One look at the pane; nothing is changed. Throws CONFLICT when no Claude Code runs in it. */
	async prepare(target: string, terminalId: string): Promise<ArmPlan> {
		let found: Awaited<ReturnType<typeof probeSession>>;
		try {
			found = await probeSession(
				this.#deps.run,
				this.#deps.driverTarget(target),
				terminalId,
			);
		} catch (error) {
			if (error instanceof NeoError) throw error;
			throw new NeoError(
				"UNAVAILABLE",
				`The ${kindOf(target)} is not reachable.`,
			);
		}
		if (!found.ok)
			throw new NeoError(
				"CONFLICT",
				"Claude Code is not running in this session.",
			);
		return {
			target,
			terminalId,
			claudeSession: found.session.sessionId,
			root: projectRootOf(found.session.cwd),
		};
	}

	/** Records the arm, holds the machine's link and writes the arm files (the full set of the machine). */
	async commit(plan: ArmPlan, scope: ArmScope): Promise<ArmRecord> {
		const known = this.#records.get(plan.terminalId);
		if (
			!known &&
			[...this.#records.values()].filter((r) => r.target === plan.target)
				.length >= ARM_LIMITS.perTarget
		)
			throw new NeoError(
				"CONFLICT",
				`Too many sessions of this ${kindOf(plan.target)} answer dialogs from neod.`,
			);
		const now = this.#deps.clock();
		const record: ArmRecord = {
			terminalId: plan.terminalId,
			target: plan.target,
			claudeSession: plan.claudeSession,
			root: plan.root,
			scope,
			armedAt: now,
			expiresAt: now + ARM_LIMITS.lifetimeMs,
			knownHosts: new Set(),
		};
		this.#records.set(plan.terminalId, record);
		this.#hold(plan.target);
		if (!(await this.#sync(plan.target))) {
			// nothing was written for it, so it is not armed: put the previous state back
			if (this.#records.get(plan.terminalId) === record) {
				if (known) this.#records.set(plan.terminalId, known);
				else this.#records.delete(plan.terminalId);
			}
			this.#releaseIfIdle(plan.target);
			this.#schedule();
			throw new NeoError(
				"UNAVAILABLE",
				`neod could not reach the ${kindOf(plan.target)} to switch this on.`,
			);
		}
		this.#schedule();
		this.#deps.onChange(plan.terminalId);
		return record;
	}

	async disarm(terminalId: string, reason: DisarmReason): Promise<void> {
		const record = this.#records.get(terminalId);
		if (!record) return;
		this.#records.delete(terminalId);
		this.#socketSeen.delete(terminalId);
		this.#deps.onDisarm?.(terminalId, reason);
		this.#deps.onChange(terminalId);
		const { target, claudeSession } = record;
		const others = [...this.#records.values()].some((r) => r.target === target);
		this.#releaseIfIdle(target);
		this.#schedule();
		if (reason !== "owner")
			this.#deps.onAudit(`claude.approvals.${reason}`, terminalId, {
				machine: target,
			});
		// a failing script changes nothing: neo's record decides, and the next sync clears the file
		if (others && claudeSession !== null)
			await this.#run(target, ["disarm", claudeSession]);
		else await this.#sync(target);
	}

	/** Every arm of a target ends. The records go in this step, so that no answer finds one after it. */
	disarmTarget(target: string): void {
		for (const record of [...this.#records.values()])
			if (record.target === target)
				void this.disarm(record.terminalId, "off").catch(() => {});
	}

	/** The record for a request, or undefined: the session is not armed on this machine, or the arm is over. */
	recordFor(target: string, claudeSession: string): ArmRecord | undefined {
		const now = this.#deps.clock();
		for (const record of this.#records.values())
			if (
				record.target === target &&
				record.claudeSession === claudeSession &&
				now < record.expiresAt
			)
				return record;
		return undefined;
	}

	get(terminalId: string): ArmRecord | undefined {
		const record = this.#records.get(terminalId);
		return record && this.#deps.clock() < record.expiresAt ? record : undefined;
	}

	socket(target: string): "ready" | "down" {
		return this.#deps.link.transport(target) === "socket" ? "ready" : "down";
	}

	/** One round of looks at the armed sessions; two rounds never run at once. */
	tick(): Promise<void> {
		this.#ticking ??= this.#tick().finally(() => {
			this.#ticking = null;
		});
		return this.#ticking;
	}

	async #tick(): Promise<void> {
		for (const record of [...this.#records.values()]) {
			if (this.#stopped) return;
			if (this.#records.get(record.terminalId) !== record) continue;
			const socket = this.socket(record.target);
			if (this.#socketSeen.get(record.terminalId) !== socket) {
				this.#socketSeen.set(record.terminalId, socket);
				this.#deps.onChange(record.terminalId);
			}
			if (this.#deps.clock() >= record.expiresAt) {
				await this.disarm(record.terminalId, "expired");
				continue;
			}
			if (this.#deps.terminalEnded(record.terminalId)) {
				await this.disarm(record.terminalId, "ended");
				continue;
			}
			let found: Awaited<ReturnType<typeof probeSession>>;
			try {
				found = await probeSession(
					this.#deps.run,
					this.#deps.driverTarget(record.target),
					record.terminalId,
				);
			} catch {
				continue; // could not look: nothing changes
			}
			if (this.#records.get(record.terminalId) !== record) continue;
			const next = found.ok ? found.session.sessionId : null;
			if (next === record.claudeSession) continue;
			const from = record.claudeSession;
			record.claudeSession = next;
			if (found.ok) {
				record.root = projectRootOf(found.session.cwd);
				// what was allowed for the old Claude session is not allowed for the new one
				record.knownHosts.clear();
			}
			this.#deps.onMove?.(record.terminalId, from);
			await this.#sync(record.target);
			if (next !== null)
				this.#deps.onAudit("claude.approvals.moved", record.terminalId, {
					machine: record.target,
					claudeSession: next,
				});
			this.#deps.onChange(record.terminalId);
		}
	}

	#schedule(): void {
		if (this.#stopped) return;
		if (this.#records.size === 0) {
			if (this.#timer !== null) this.#deps.timers.clearTimeout(this.#timer);
			this.#timer = null;
			return;
		}
		if (this.#timer !== null) return;
		this.#timer = this.#deps.timers.setTimeout(() => {
			this.#timer = null;
			void this.tick()
				.catch(() => {})
				.finally(() => this.#schedule());
		}, ARM_LIMITS.probeMs);
	}

	#hold(target: string): void {
		if (this.#links.has(target)) return;
		this.#links.set(target, this.#deps.link.acquire(target));
	}

	#releaseIfIdle(target: string): void {
		if ([...this.#records.values()].some((r) => r.target === target)) return;
		const release = this.#links.get(target);
		this.#links.delete(target);
		release?.();
	}

	/** The arm files of a machine are set to exactly the armed Claude sessions, one script at a time per machine. */
	#sync(target: string): Promise<boolean> {
		const previous = this.#chains.get(target) ?? Promise.resolve();
		const next = previous
			.catch(() => {})
			.then(() => {
				const ids = new Set<string>();
				for (const record of this.#records.values())
					if (record.target === target && record.claudeSession !== null)
						ids.add(record.claudeSession);
				return this.#run(target, ["sync", ...ids]);
			});
		this.#chains.set(target, next);
		return next;
	}

	async #run(target: string, args: string[]): Promise<boolean> {
		const driverTarget = this.#deps.driverTarget(target);
		try {
			const result = await this.#deps.run({
				...(driverTarget !== undefined ? { target: driverTarget } : {}),
				script: ARM_SCRIPT,
				args,
				timeoutMs: 10_000,
			});
			return result.code === 0;
		} catch {
			return false;
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#timer !== null) this.#deps.timers.clearTimeout(this.#timer);
		this.#timer = null;
		for (const release of this.#links.values()) release();
		this.#links.clear();
		this.#records.clear();
		this.#socketSeen.clear();
	}
}

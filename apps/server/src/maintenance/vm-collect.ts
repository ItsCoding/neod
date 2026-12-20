import type { TerminalDriver } from "@neo/host";
import { type Machine, NeoError, type VmCheckView } from "@neo/shared";
import {
	isDebianLike,
	VM_COLLECT_SCRIPT,
	VmAnswerError,
	VmAnswerReader,
} from "./vm-parse.js";
import type { VmCheckRow, VmStore } from "./vm-store.js";

const SIX_HOURS = 6 * 3_600_000;
const FIRST_DELAY_MS = 90_000;
const SCRIPT_TIMEOUT_MS = 60_000;
/** At most this many collections run at once. */
const MAX_PARALLEL = 2;

export interface VmCollectorDeps {
	store: VmStore;
	terminal: Pick<TerminalDriver, "runScript">;
	/** The machines as the server sees them. */
	machines: () => Machine[];
	/** Whether neo has terminal access (an enrolment) to the machine. */
	isEnrolled: (machineId: string) => boolean;
	clock: () => number;
	/** The newest upgrade job of a machine, for the row. */
	latestUpgrade?: (
		machineId: string,
	) => { jobId: string; state: string } | null;
	onError?: (error: unknown) => void;
	/** Defaults to 6 h. */
	intervalMs?: number;
	/** Defaults to 90 s: the first collection after the server started. */
	firstDelayMs?: number;
}

export interface VmCollector {
	/** Collects one VM now (a VM that is not covered answers with its reason, without a connection). */
	collect(machineId: string): Promise<VmCheckView>;
	/** Collects every running covered VM. */
	collectAll(): Promise<void>;
	/** The view of a machine from what is stored and its live coverage; no connection. */
	view(machine: Machine): VmCheckView;
	/** Whether neo can look into the machine right now. */
	coverage(machine: Machine): {
		covered: boolean;
		reason: string | null;
		action: "enrol" | "start" | null;
	};
	/** Whether the machine is a non-Windows guest with an enrolment, running or not (auto-update's list of VMs). */
	enrolled(machine: Machine): boolean;
	start(): void;
	stop(): void;
}

function messageOf(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.replace(/\s+/g, " ").slice(0, 200) || "unknown error";
}

export function createVmCollector(deps: VmCollectorDeps): VmCollector {
	const { store, clock } = deps;
	const inFlight = new Map<string, Promise<void>>();
	const waiting: Array<() => void> = [];
	let active = 0;
	let timer: ReturnType<typeof setInterval> | null = null;
	let first: ReturnType<typeof setTimeout> | null = null;
	const controller = new AbortController();

	async function slot<T>(work: () => Promise<T>): Promise<T> {
		if (active >= MAX_PARALLEL)
			await new Promise<void>((resolve) => waiting.push(resolve));
		active += 1;
		try {
			return await work();
		} finally {
			active -= 1;
			waiting.shift()?.();
		}
	}

	/** The machine is one neo can look into whenever it runs: a non-Windows guest with an enrolment (its state is not asked). */
	function enrolled(machine: Machine): boolean {
		return machine.os.family !== "windows" && deps.isEnrolled(machine.id);
	}

	function coverage(machine: Machine) {
		if (machine.os.family === "windows")
			return { covered: false, reason: "Windows guest", action: null } as const;
		if (!deps.isEnrolled(machine.id))
			return {
				covered: false,
				reason: "not enrolled",
				action: "enrol",
			} as const;
		if (machine.state !== "running")
			return {
				covered: false,
				reason: machine.state,
				action: machine.state === "stopped" ? "start" : null,
			} as const;
		if (!machine.ip)
			return { covered: false, reason: "no address", action: null } as const;
		return { covered: true, reason: null, action: null } as const;
	}

	function view(machine: Machine): VmCheckView {
		const live = coverage(machine);
		const row = store.get(machine.id);
		const upgrade = deps.latestUpgrade?.(machine.id) ?? null;
		const base = {
			machineId: machine.id,
			name: machine.name,
			upgrade,
		};
		if (!live.covered)
			return {
				...base,
				coverage: "not-covered",
				reason: live.reason,
				collectedAt: row?.collectedAt ?? null,
				dataAt: row?.dataAt ?? null,
				listsAgeMs: null,
				updates: [],
				rebootRequired: false,
			};
		if (!row)
			return {
				...base,
				coverage: "failed",
				reason: "not checked yet",
				collectedAt: null,
				dataAt: null,
				listsAgeMs: null,
				updates: [],
				rebootRequired: false,
			};
		return {
			...base,
			coverage: row.status,
			reason: row.status === "ok" ? null : row.reason,
			collectedAt: row.collectedAt,
			dataAt: row.dataAt,
			listsAgeMs: row.listsAgeMs,
			updates: row.status === "not-covered" ? [] : row.updates,
			rebootRequired: row.status === "not-covered" ? false : row.rebootRequired,
		};
	}

	async function run(machine: Machine): Promise<void> {
		const runScript = deps.terminal.runScript;
		const fail = (reason: string) => store.fail(machine.id, reason, clock());
		if (!runScript) return fail(`couldn't reach ${machine.name}: no ssh path`);
		const reader = new VmAnswerReader();
		const stop = new AbortController();
		const onStop = () => stop.abort();
		controller.signal.addEventListener("abort", onStop, { once: true });
		try {
			let code: number;
			try {
				const result = await runScript.call(deps.terminal, {
					target: machine.name,
					script: VM_COLLECT_SCRIPT,
					timeoutMs: SCRIPT_TIMEOUT_MS,
					signal: stop.signal,
					onLine: (line) => {
						reader.push(line.replace(/\r$/, ""));
						if (reader.overflow) stop.abort();
					},
				});
				code = result.code;
			} catch (error) {
				if (reader.overflow)
					return fail(`answer from ${machine.name}: ${reader.overflow}`);
				return fail(`couldn't reach ${machine.name}: ${messageOf(error)}`);
			}
			if (code !== 0)
				return fail(`the check failed in ${machine.name} (exit ${code})`);
			let answer: ReturnType<VmAnswerReader["finish"]>;
			try {
				answer = reader.finish();
			} catch (error) {
				const why =
					error instanceof VmAnswerError ? error.message : messageOf(error);
				return fail(
					why === "the answer is incomplete"
						? `incomplete answer from ${machine.name}`
						: `answer from ${machine.name}: ${why}`,
				);
			}
			const now = clock();
			const common: Omit<VmCheckRow, "status" | "reason"> = {
				machineId: machine.id,
				collectedAt: now,
				dataAt: now,
				osRelease: answer.osRelease,
				listsAgeMs: answer.listsAgeMs,
				updates: [],
				rebootRequired: false,
			};
			if (!isDebianLike(answer.osRelease)) {
				store.put({
					...common,
					status: "not-covered",
					reason: "not a Debian-based guest",
					dpkgStatus: null,
				});
				return;
			}
			store.put({
				...common,
				status: "ok",
				reason: null,
				updates: answer.updates,
				rebootRequired: answer.rebootRequired,
				dpkgStatus: answer.dpkgStatus,
			});
		} finally {
			controller.signal.removeEventListener("abort", onStop);
		}
	}

	async function collect(machineId: string): Promise<VmCheckView> {
		const machine = deps.machines().find((m) => m.id === machineId);
		if (!machine) throw new NeoError("NOT_FOUND", "No such machine");
		if (!coverage(machine).covered) return view(machine);
		let pending = inFlight.get(machineId);
		if (!pending) {
			pending = slot(() => run(machine))
				.catch((error) => {
					deps.onError?.(error);
					store.fail(machine.id, `couldn't check ${machine.name}`, clock());
				})
				.finally(() => {
					inFlight.delete(machineId);
				});
			inFlight.set(machineId, pending);
		}
		await pending;
		// The machine may have changed while it ran; the view reads the live state.
		return view(deps.machines().find((m) => m.id === machineId) ?? machine);
	}

	async function collectAll(): Promise<void> {
		const targets = deps.machines().filter((m) => coverage(m).covered);
		await Promise.allSettled(targets.map((m) => collect(m.id)));
	}

	return {
		collect,
		collectAll,
		view,
		coverage,
		enrolled,
		start() {
			if (timer) return;
			timer = setInterval(
				() => void collectAll().catch((e) => deps.onError?.(e)),
				deps.intervalMs ?? SIX_HOURS,
			);
			timer.unref?.();
			first = setTimeout(
				() => void collectAll().catch((e) => deps.onError?.(e)),
				deps.firstDelayMs ?? FIRST_DELAY_MS,
			);
			first.unref?.();
		},
		stop() {
			if (timer) clearInterval(timer);
			if (first) clearTimeout(first);
			timer = null;
			first = null;
			controller.abort();
		},
	};
}

import type { Machine } from "@neo/shared";

// Every running machine off before the host goes down, and exactly those on again when it does not. One way for the owner's restart
// and switch-off (hostops/power.ts) and for auto-update (autoupdate/host-pipeline.ts): all at once, three minutes, then the power
// is taken away.

/** How long a machine has to shut down by itself. */
export const MACHINE_STOP_MS = 3 * 60_000;
const POLL_MS = 2000;

export interface StopMachines {
	/** The names of the machines that are on. */
	running(): string[];
	power(name: string, action: "shutdown" | "forceOff" | "start"): Promise<void>;
	/** True once it is off; false after `timeoutMs` or when `signal` ends the wait. */
	waitStopped(
		name: string,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<boolean>;
}

export interface StopAllOptions {
	/** Ends the waiting. Nothing is forced off then; what is going down goes on doing so. */
	signal: AbortSignal;
	/** The owner does not want to wait: what is still on is powered off now. */
	force?: AbortSignal;
	/** The names, before anything is asked of a machine: whoever dies now can still say whom to start. */
	onStopping?(names: string[]): void;
	onStopped?(name: string, forced: boolean): void;
	onError?(name: string, error: unknown): void;
	timeoutMs?: number;
}

/** What was on, and what of it had its power taken away. With `signal` ended, `forced` is empty and some may still be on. */
export async function stopAll(
	machines: StopMachines,
	options: StopAllOptions,
): Promise<{ stopped: string[]; forced: string[] }> {
	const { signal, force } = options;
	const running = machines.running();
	if (running.length === 0) return { stopped: [], forced: [] };
	options.onStopping?.(running);
	await Promise.all(
		running.map((name) =>
			machines
				.power(name, "shutdown")
				.catch((error) => options.onError?.(name, error)),
		),
	);
	const wait = force ? AbortSignal.any([signal, force]) : signal;
	const off = await Promise.all(
		running.map(async (name) => {
			const done = await machines.waitStopped(
				name,
				options.timeoutMs ?? MACHINE_STOP_MS,
				wait,
			);
			if (done) options.onStopped?.(name, false);
			return done;
		}),
	);
	// The wait returns at once then: a machine that is still going down is not one that did not stop in time.
	if (signal.aborted) return { stopped: running, forced: [] };
	const forced = running.filter((_, i) => !off[i]);
	for (const name of forced) {
		await machines.power(name, "forceOff");
		options.onStopped?.(name, true);
	}
	return { stopped: running, forced };
}

/** Starts machines that `stopAll` stopped, and no other. */
export async function startAgain(
	machines: StopMachines,
	names: readonly string[],
	onError?: (name: string, error: unknown) => void,
): Promise<{ started: string[]; failed: string[]; going: string[] }> {
	const started: string[] = [];
	const failed: string[] = [];
	const going: string[] = [];
	if (names.length === 0) return { started, failed, going };
	let on: string[] | null;
	try {
		on = machines.running();
	} catch {
		on = null;
	}
	const startOne = async (name: string): Promise<void> => {
		try {
			await machines.power(name, "start");
			started.push(name);
		} catch (error) {
			onError?.(name, error);
			failed.push(name);
		}
	};
	// The machines that are off come first: neod may stop while the others are waited for (up to three minutes).
	for (const name of names) if (!on?.includes(name)) await startOne(name);
	// A machine that was asked to shut down and is not off yet (the run was cancelled while it went down) is neither started
	// (it is running) nor forced: it gets the time it needs, and is left alone when that is not enough.
	const stillOn = names.filter((name) => on?.includes(name));
	const off = await Promise.all(
		stillOn.map((name) =>
			machines
				.waitStopped(name, MACHINE_STOP_MS, new AbortController().signal)
				.catch(() => false),
		),
	);
	for (const [i, name] of stillOn.entries()) {
		if (off[i]) await startOne(name);
		else going.push(name);
	}
	return { started, failed, going };
}

const isOn = (machine: Machine): boolean =>
	machine.state === "running" || machine.state === "paused";

/** The machines of one box, through the machine service. */
export function stopMachinesOf(
	service: {
		list(): Machine[];
		power(
			name: string,
			action: "shutdown" | "forceOff" | "start",
		): Promise<void>;
	},
	box: string,
	pollMs = POLL_MS,
): StopMachines {
	const running = () =>
		service
			.list()
			.filter((m) => (m.box ?? "local") === box && isOn(m))
			.map((m) => m.name)
			.sort();
	return {
		running,
		power: (name, action) => service.power(name, action),
		waitStopped: async (name, timeoutMs, signal) => {
			const end = Date.now() + timeoutMs;
			while (!signal.aborted && Date.now() < end) {
				if (!running().includes(name)) return true;
				await new Promise<void>((resolve) => {
					const timer = setTimeout(done, Math.min(pollMs, end - Date.now()));
					function done() {
						clearTimeout(timer);
						signal.removeEventListener("abort", done);
						resolve();
					}
					signal.addEventListener("abort", done, { once: true });
				});
			}
			return !running().includes(name);
		},
	};
}

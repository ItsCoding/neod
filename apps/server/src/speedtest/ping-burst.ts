import { spawn as nodeSpawn } from "node:child_process";
import { PING_BIN } from "../connectivity/probes.js";

// One ping burst for the packet loss of the speed test: 100 echo requests to 1.1.1.1, five per second, read from the summary line
// the system `ping` prints at its end. The argv is fixed and ping runs without a shell. When ping cannot run (no binary, no
// permission for an ICMP socket) the burst is `unavailable`: there is no TCP fallback, because TCP retransmits hide loss.

export type SpawnLike = typeof import("node:child_process").spawn;

export const BURST_ARGV = [
	"-n",
	"-i",
	"0.2",
	"-c",
	"100",
	"-W",
	"1",
	"1.1.1.1",
] as const;

export type BurstOutcome =
	| { kind: "result"; sent: number; received: number }
	| { kind: "unavailable"; why: string };

export interface Burst {
	/** Never rejects. */
	done: Promise<BurstOutcome>;
	/** Asks ping to stop; it prints its summary of what it sent so far. */
	stop(): void;
}

export const NO_PING = "This host cannot send pings";
export const NO_SUMMARY = "ping gave no summary";

/** 100 packets at 0.2 s are 20 s; this is the most a burst may take, then it is stopped. */
const WATCHDOG_MS = 40_000;
/** How long ping gets to print its summary after SIGINT before it is killed. */
const STOP_GRACE_MS = 3000;
/** Only the end of the output is read (the summary); a longer one is cut from the front. */
const MAX_OUTPUT = 64 * 1024;

const SUMMARY = /(\d+) packets transmitted, (\d+)(?: packets)? received/;
const REPLY_SEQ = /icmp_seq=(\d+)/g;

/**
 * Packets sent in the last second before a stop: ping prints its summary at SIGINT without waiting for them, so they would
 * count as lost whatever the line does (`-W 1` is one second, five packets at 0.2 s). A stopped burst leaves them out.
 */
export const IN_FLIGHT_PACKETS = 5;

/** The result of a burst that was stopped: the packets still in flight at the stop are neither sent nor lost. */
function trimInFlight(
	sent: number,
	received: number,
	output: string,
): { sent: number; received: number } {
	const kept = Math.max(0, sent - IN_FLIGHT_PACKETS);
	const seqs = new Set<number>();
	for (const m of output.matchAll(REPLY_SEQ)) seqs.add(Number(m[1]));
	// iputils counts icmp_seq from 1, macOS from 0.
	const base = seqs.has(0) ? 0 : 1;
	let answeredInFlight = 0;
	for (const seq of seqs) if (seq - base >= kept) answeredInFlight += 1;
	return { sent: kept, received: Math.max(0, received - answeredInFlight) };
}

export function startBurst(
	deps: { spawn?: SpawnLike; bin?: string } = {},
): Burst {
	const spawn = deps.spawn ?? nodeSpawn;
	let settle: (outcome: BurstOutcome) => void = () => {};
	const done = new Promise<BurstOutcome>((resolve) => {
		settle = resolve;
	});
	let ended = false;
	let stopped = false;
	let output = "";
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	let grace: ReturnType<typeof setTimeout> | undefined;

	const finish = (outcome: BurstOutcome): void => {
		if (ended) return;
		ended = true;
		clearTimeout(watchdog);
		clearTimeout(grace);
		settle(outcome);
	};

	let child: ReturnType<SpawnLike>;
	try {
		child = spawn(deps.bin ?? PING_BIN, [...BURST_ARGV], {
			stdio: ["ignore", "pipe", "ignore"],
			shell: false,
		});
	} catch {
		finish({ kind: "unavailable", why: NO_PING });
		return { done, stop() {} };
	}

	child.stdout?.on("data", (chunk: Buffer | string) => {
		output += chunk.toString();
		if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
	});
	child.on("error", () => finish({ kind: "unavailable", why: NO_PING }));
	child.on("close", (code: number | null) => {
		if (code === 2) return finish({ kind: "unavailable", why: NO_PING });
		const m = SUMMARY.exec(output);
		if (!m) return finish({ kind: "unavailable", why: NO_SUMMARY });
		const sent = Number(m[1]);
		const received = Number(m[2]);
		finish({
			kind: "result",
			...(stopped ? trimInFlight(sent, received, output) : { sent, received }),
		});
	});

	const stop = (): void => {
		if (ended || stopped) return;
		stopped = true;
		clearTimeout(watchdog);
		try {
			child.kill("SIGINT");
		} catch {
			// already gone
		}
		grace = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			finish({ kind: "unavailable", why: NO_SUMMARY });
		}, STOP_GRACE_MS);
		grace.unref?.();
	};
	watchdog = setTimeout(stop, WATCHDOG_MS);
	watchdog.unref?.();

	return { done, stop };
}

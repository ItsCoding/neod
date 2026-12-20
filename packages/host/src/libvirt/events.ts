import type { SpawnStream, VmEvent } from "../ports.js";
import { VIRSH_URI } from "./virsh.js";

export interface ParsedEvent {
	at: number;
	event: string;
	name: string;
	disk: string | null;
	detail: string;
}

// From the spike (section 7). The disk name stops before the colon: `disk scsi0-0-0-0: opened`.
const EVENT_LINE =
	/^(\S+ \S+): event '([^']+)' for domain '(.*?)'(?: disk ([^:\s]+))?:? ?(.*)$/;

/** `2026-10-29 22:36:16.409+0000` to UTC epoch ms. */
function parseTimestamp(text: string): number | null {
	const match =
		/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?([+-]\d\d)(\d\d)$/.exec(
			text,
		);
	if (!match) return null;
	const [, date, time, ms = "0", offH = "+00", offM = "00"] = match;
	const sign = offH.startsWith("-") ? -1 : 1;
	const offsetMs = sign * (Math.abs(Number(offH)) * 60 + Number(offM)) * 60_000;
	const at = Date.parse(`${date}T${time}.${ms.padEnd(3, "0")}Z`) - offsetMs;
	return Number.isNaN(at) ? null : at;
}

/** One line of `virsh event --all --loop --timestamp`; null for footer lines and anything else. */
export function parseEventLine(line: string): ParsedEvent | null {
	const match = EVENT_LINE.exec(line);
	if (!match) return null;
	const [, stamp = "", event = "", name = "", disk = null, detail = ""] = match;
	const at = parseTimestamp(stamp);
	if (at === null) return null;
	return { at, event, name, disk, detail: detail.trim() };
}

const DEFAULT_BACKOFF = [1000, 2000, 5000, 10_000];
const HEALTHY_MS = 60_000;
/** A continuation line (leading tab) arrives right after its event; this is how long an event waits for one. */
const CONTINUATION_WAIT_MS = 30;

export interface EventStream {
	stop(): void;
}

/**
 * Streams `virsh event --all --loop --timestamp` as hints (L7: the order is unreliable, so a consumer re-reads the
 * domain after each event). When virsh exits (libvirtd restarted) it waits the next backoff, starts virsh again and
 * emits `{ type: "resync" }`; the backoff starts over once a stream lived for 60 s.
 */
export function createEventStream(opts: {
	spawn: SpawnStream;
	onEvent(event: VmEvent): void;
	backoffMs?: number[];
	clock?: () => number;
}): EventStream {
	const backoff = opts.backoffMs ?? DEFAULT_BACKOFF;
	const clock = opts.clock ?? Date.now;
	let stopped = false;
	let attempt = 0;
	let kill: (() => void) | null = null;
	let restart: ReturnType<typeof setTimeout> | null = null;

	const start = (): void => {
		if (stopped) return;
		const startedAt = clock();
		const child = opts.spawn("virsh", [
			"-c",
			VIRSH_URI,
			"event",
			"--all",
			"--loop",
			"--timestamp",
		]);
		kill = () => child.kill();

		let buffer = "";
		let pending: ParsedEvent | null = null;
		let flushTimer: ReturnType<typeof setTimeout> | null = null;
		const flush = (): void => {
			if (flushTimer) clearTimeout(flushTimer);
			flushTimer = null;
			if (!pending) return;
			const event = pending;
			pending = null;
			if (stopped) return;
			opts.onEvent({
				type: "domain",
				name: event.name,
				event: event.event,
				detail: event.detail,
				at: event.at,
			});
		};
		const line = (text: string): void => {
			if (text.startsWith("\t") || text.startsWith(" \t")) {
				// Continuation of the previous event (for example `job-completed`).
				if (pending) {
					pending.detail = `${pending.detail}\n${text.trim()}`.trim();
					return;
				}
				return;
			}
			const parsed = parseEventLine(text);
			flush();
			if (!parsed) return;
			pending = parsed;
			flushTimer = setTimeout(flush, CONTINUATION_WAIT_MS);
			flushTimer.unref?.();
		};

		child.stdout.on("data", (chunk: Buffer | string) => {
			buffer += chunk.toString();
			let at = buffer.indexOf("\n");
			while (at >= 0) {
				line(buffer.slice(0, at).replace(/\r$/, ""));
				buffer = buffer.slice(at + 1);
				at = buffer.indexOf("\n");
			}
		});
		child.onExit(() => {
			flush();
			kill = null;
			if (stopped) return;
			if (clock() - startedAt >= HEALTHY_MS) attempt = 0;
			const wait = backoff[Math.min(attempt, backoff.length - 1)] ?? 1000;
			attempt += 1;
			restart = setTimeout(() => {
				restart = null;
				if (stopped) return;
				start();
				opts.onEvent({ type: "resync" });
			}, wait);
		});
	};

	start();
	return {
		stop() {
			stopped = true;
			if (restart) clearTimeout(restart);
			restart = null;
			kill?.();
			kill = null;
		},
	};
}

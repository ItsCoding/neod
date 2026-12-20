import type { DockerEvent, SpawnStream } from "../ports.js";
import { lineSplitter } from "./cli.js";
import { parseJsonLines } from "./parse.js";

// `docker events` as a hint stream (D10, like L7): when the stream dies it is started again with a growing pause
// (1, 2, 5, then every 10 s), and each time it is back a `resync` event tells the listeners to read everything again,
// because events may have been missed meanwhile.

export const EVENT_BACKOFF_MS = [1000, 2000, 5000, 10_000];
/** A new stream that is still running after this long counts as connected. */
const CONNECTED_AFTER_MS = 500;

export const EVENT_ARGS = [
	"events",
	"--format",
	"{{json .}}",
	"--filter",
	"type=container",
	"--filter",
	"type=network",
	"--filter",
	"type=volume",
	"--filter",
	"type=image",
];

type EventType = Extract<DockerEvent, { action: string }>["type"];
const TYPES: readonly string[] = ["container", "network", "volume", "image"];

/** One line of `docker events --format '{{json .}}'`; null for anything that is not an event of the four types. */
export function parseDockerEvent(
	raw: Record<string, unknown>,
): DockerEvent | null {
	const type = typeof raw.Type === "string" ? raw.Type : "";
	if (!TYPES.includes(type)) return null;
	const actor =
		typeof raw.Actor === "object" && raw.Actor !== null
			? (raw.Actor as Record<string, unknown>)
			: {};
	const attributes =
		typeof actor.Attributes === "object" && actor.Attributes !== null
			? (actor.Attributes as Record<string, unknown>)
			: {};
	// "exec_start: wget ..." and "health_status: unhealthy": the verb only, a command line is not a hint
	const action = (typeof raw.Action === "string" ? raw.Action : "")
		.split(":")[0]
		?.trim() as string;
	const nano = typeof raw.timeNano === "number" ? raw.timeNano : null;
	const secs = typeof raw.time === "number" ? raw.time : null;
	const name = attributes.name;
	const project = attributes["com.docker.compose.project"];
	return {
		type: type as EventType,
		action,
		id: typeof actor.ID === "string" ? actor.ID : "",
		name: typeof name === "string" ? name : null,
		project: typeof project === "string" ? project : null,
		at:
			nano !== null
				? Math.floor(nano / 1e6)
				: secs !== null
					? secs * 1000
					: Date.now(),
	};
}

export interface DockerEvents {
	stop(): void;
}

export function createDockerEvents(opts: {
	open: (args: string[]) => ReturnType<SpawnStream>;
	onEvent: (e: DockerEvent) => void;
	backoffMs?: number[];
	connectedAfterMs?: number;
}): DockerEvents {
	const backoff = opts.backoffMs ?? EVENT_BACKOFF_MS;
	const settle = opts.connectedAfterMs ?? CONNECTED_AFTER_MS;
	let stopped = false;
	let attempt = 0;
	let failures = 0;
	let child: ReturnType<SpawnStream> | null = null;
	let timer: NodeJS.Timeout | undefined;
	let connectedTimer: NodeJS.Timeout | undefined;

	const start = () => {
		if (stopped) return;
		attempt++;
		const mine = attempt;
		let alive = true;
		let spawned: ReturnType<SpawnStream>;
		try {
			spawned = opts.open(EVENT_ARGS);
		} catch {
			schedule();
			return;
		}
		child = spawned;
		const split = lineSplitter((line) => {
			for (const raw of parseJsonLines(line)) {
				const event = parseDockerEvent(raw);
				if (event && !stopped) opts.onEvent(event);
			}
		});
		spawned.stdout.on("data", (chunk) => split.push(chunk));
		spawned.stdout.on("end", () => split.end());
		// no reader on stderr would let its pipe fill up
		spawned.stderr?.on("data", () => {});
		connectedTimer = setTimeout(() => {
			if (!alive || stopped) return;
			failures = 0;
			// the first connection has nothing to catch up on
			if (mine > 1) opts.onEvent({ type: "resync" });
		}, settle);
		spawned.onExit(() => {
			alive = false;
			clearTimeout(connectedTimer);
			if (child === spawned) child = null;
			if (!stopped) schedule();
		});
	};

	const schedule = () => {
		const wait = backoff[Math.min(failures, backoff.length - 1)] ?? 10_000;
		failures++;
		timer = setTimeout(start, wait);
	};

	start();

	return {
		stop() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(connectedTimer);
			child?.kill();
			child = null;
		},
	};
}

import { LOG_LIMITS } from "@neo/shared/docker";
import { NeoError } from "@neo/shared/errors";
import { type DockerCli, lineSplitter } from "./cli.js";
import { assertDockerId } from "./ids.js";
import { parseLogLine } from "./parse.js";

export interface LogLineOut {
	container: string;
	stream: "stdout" | "stderr";
	at: number;
	text: string;
}

export const CUT_MARKER = " [line cut by neod]";

/** A line over `LOG_LIMITS.MAX_LINE_CHARS` is shortened and says so. */
export function cutLongLine(text: string): string {
	return text.length > LOG_LIMITS.MAX_LINE_CHARS
		? `${text.slice(0, LOG_LIMITS.MAX_LINE_CHARS)}${CUT_MARKER}`
		: text;
}

/** How long the first lines of a follow are collected so that containers started together come out in time order. */
const SETTLE_MS = 150;

interface Pending extends LogLineOut {
	ns: number;
	seq: number;
}

/**
 * `docker logs --timestamps --tail <n> [--since <rfc3339>] [--follow] -- <id>` for each container; stdout and stderr of
 * the container arrive on the two streams of the docker child and are kept apart. Lines of several containers are
 * merged by time (with the nanoseconds below the millisecond, then arrival order): all of them for a one-shot read,
 * the first `SETTLE_MS` of a follow, after that in arrival order.
 */
export function readLogs(
	cli: DockerCli,
	ids: string[],
	opts: { tail: number; since?: number; follow: boolean },
	onLine: (l: LogLineOut) => void,
): { stop(): void; done: Promise<void> } {
	for (const id of ids) assertDockerId(id);
	if (!Number.isInteger(opts.tail) || opts.tail < 0 || opts.tail > 100_000)
		throw new NeoError("INVALID", "tail must be a whole number up to 100000");
	if (opts.since !== undefined && Number.isNaN(new Date(opts.since).getTime()))
		throw new NeoError("INVALID", "since must be a time");

	const children: { kill(): void }[] = [];
	let stopped = false;
	let seq = 0;
	let buffer: Pending[] | null = [];
	let settleTimer: NodeJS.Timeout | undefined;

	const deliver = (l: Pending) => {
		if (stopped) return;
		onLine({
			container: l.container,
			stream: l.stream,
			at: l.at,
			text: l.text,
		});
	};
	const flush = () => {
		clearTimeout(settleTimer);
		if (buffer === null) return;
		const sorted = buffer.sort(
			(a, b) => a.at - b.at || a.ns - b.ns || a.seq - b.seq,
		);
		buffer = null;
		for (const l of sorted) deliver(l);
	};
	const accept = (l: Pending) => {
		if (buffer === null) return deliver(l);
		buffer.push(l);
		if (opts.follow && settleTimer === undefined)
			settleTimer = setTimeout(flush, SETTLE_MS);
	};

	const args = (id: string) => [
		"logs",
		"--timestamps",
		"--tail",
		String(opts.tail),
		...(opts.since !== undefined
			? ["--since", new Date(opts.since).toISOString()]
			: []),
		...(opts.follow ? ["--follow"] : []),
		"--",
		id,
	];

	const runs = ids.map(
		(id) =>
			new Promise<void>((resolve) => {
				const child = cli.open(args(id));
				children.push(child);
				const pending: Promise<void>[] = [];
				const wire = (
					stream: NodeJS.ReadableStream | undefined,
					which: "stdout" | "stderr",
				) => {
					if (!stream) return;
					pending.push(
						new Promise((done) => {
							const split = lineSplitter((line) => {
								const parsed = parseLogLine(line);
								accept({
									container: id,
									stream: which,
									at: parsed?.at ?? Date.now(),
									ns: parsed?.ns ?? 0,
									text: cutLongLine(parsed ? parsed.text : line),
									seq: seq++,
								});
							});
							stream.on("data", (chunk) => split.push(chunk));
							const end = () => {
								split.end();
								done();
							};
							stream.on("end", end);
							stream.on("error", end);
						}),
					);
				};
				wire(child.stdout, "stdout");
				wire(child.stderr, "stderr");
				child.onExit(() => {
					const grace = new Promise<void>((r) => setTimeout(r, 1000));
					void Promise.race([Promise.all(pending).then(() => {}), grace]).then(
						() => resolve(),
					);
				});
			}),
	);

	const done = Promise.all(runs).then(() => {
		flush();
	});

	return {
		stop() {
			stopped = true;
			clearTimeout(settleTimer);
			for (const c of children) c.kill();
		},
		done,
	};
}

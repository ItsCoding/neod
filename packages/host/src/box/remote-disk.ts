import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
	BOX_DISK_LIMITS,
	BOX_DISK_STOP,
	BoxDiskScanOut,
	DISK_MAX_CHILDREN,
	DISK_MAX_DEPTH,
	DISK_MAX_NODES,
	type DiskScanProgress,
	DiskScanResult,
	HELPER_MAX_PROGRESS_BYTES,
	NeoError,
	parseWireLine,
} from "@neo/shared";
import type { BoxConnection } from "./connection.js";
import { LineError, LineReader } from "./lines.js";
import { readExactly, unavailable } from "./stream-io.js";

// The Disk app's scan of a second box, as this server sees it: the agent's stream `disk.scan` (`@neo/shared/box-disk` has the
// protocol). Everything the box sends is measured before it is read and checked before anybody sees it, and an error never
// repeats what it sent.

const gunzipAsync = promisify(gunzip);

/** How long the box gets to send the tree so far: its helper has 45 s for it. */
const STOP_GRACE_MS = 60_000;

export interface ScanOnBoxOptions {
	/** What the owner calls the box. */
	name: string;
	/** Stops the walk; what it has seen is still the answer (`complete: false`). */
	signal?: AbortSignal;
	onProgress?(progress: DiskScanProgress): void;
	/** Shorter limits, for tests. */
	silenceMs?: number;
	maxMs?: number;
	stopGraceMs?: number;
}

/** Half of a surrogate pair: no text, and an address cannot be made of it. */
const HALF_CHARACTER = /\p{Surrogate}/u;

/** Whether a tree is one a walk makes: not too many nodes, not too deep, and names that are names. Never recursive. */
function plausible(tree: unknown, root: string): boolean {
	let nodes = 0;
	const todo: { node: unknown; depth: number }[] = [{ node: tree, depth: 0 }];
	for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
		const { node, depth } = next;
		nodes += 1;
		if (nodes > DISK_MAX_NODES || depth > DISK_MAX_DEPTH + 1) return false;
		if (typeof node !== "object" || node === null) return false;
		const { name, children } = node as { name?: unknown; children?: unknown };
		if (typeof name !== "string" || HALF_CHARACTER.test(name)) return false;
		if (depth === 0 ? name !== root : name.includes("/")) return false;
		if (children === undefined) continue;
		if (!Array.isArray(children) || children.length > DISK_MAX_CHILDREN + 1)
			return false;
		for (const child of children) todo.push({ node: child, depth: depth + 1 });
	}
	return true;
}

export async function scanOnBox(
	connection: Pick<BoxConnection, "stream">,
	root: string,
	o: ScanOnBoxOptions,
): Promise<DiskScanResult> {
	const { name, signal } = o;
	const unexpected = (): NeoError =>
		new NeoError("INTERNAL", `${name} sent a scan neod does not understand`);
	const lost = (): NeoError =>
		unavailable(`The connection to ${name} was lost while it was scanned`);
	signal?.throwIfAborted();

	// While the session opens a stop ends it. After that it must not: the box is told, and answers with what it has.
	const cut = new AbortController();
	const cutOnStop = (): void => cut.abort(signal?.reason);
	signal?.addEventListener("abort", cutOnStop, { once: true });
	const stream = await connection
		.stream("disk.scan", { root }, { signal: cut.signal })
		.catch((error: unknown) => {
			signal?.throwIfAborted();
			// a box of this release knows the operation; one that says it does not runs something older
			if (error instanceof NeoError && error.message === "unknown operation")
				throw unavailable(
					`${name} runs an older neod that cannot scan its disks yet. Update it first.`,
				);
			throw error;
		})
		.finally(() => signal?.removeEventListener("abort", cutOnStop));

	/** Why this side ended the session, when it did. */
	let ended: NeoError | undefined;
	const end = (why: string): void => {
		ended ??= unavailable(why);
		stream.destroy();
	};
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const after = (ms: number, why: string): ReturnType<typeof setTimeout> => {
		const timer = setTimeout(() => end(why), ms);
		timers.add(timer);
		return timer;
	};
	after(o.maxMs ?? BOX_DISK_LIMITS.maxMs, `The scan of ${name} took too long`);
	const silence = after(
		o.silenceMs ?? BOX_DISK_LIMITS.silenceMs,
		`${name} said nothing for too long while it was scanned`,
	);
	const stop = (): void => {
		stream.write(`${BOX_DISK_STOP}\n`);
		after(o.stopGraceMs ?? STOP_GRACE_MS, `${name} did not stop in time`);
	};
	stream.on("error", () => {});
	if (signal?.aborted) stop();
	else signal?.addEventListener("abort", stop, { once: true });

	try {
		const reader = new LineReader(stream, BOX_DISK_LIMITS.lineBytes);
		let lines = 0;
		let taken = Number.NEGATIVE_INFINITY;
		for (;;) {
			const line = await reader.readLine();
			if (line === null) throw lost();
			silence.refresh();
			const parsed = parseWireLine(line, BoxDiskScanOut);
			if (!parsed.ok) throw unexpected();
			const out = parsed.value;
			if ("failed" in out)
				throw new NeoError(
					out.failed.code,
					out.failed.message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200),
				);
			if ("done" in out) {
				// the session ends after these bytes, which `silence` waits for as it does for a line
				const data = await readExactly(
					reader.takeover().on("data", () => silence.refresh()),
					out.done.bytes,
					"the scan",
				).catch((error: unknown) => {
					throw error instanceof NeoError && error.code === "INTERNAL"
						? unexpected()
						: lost();
				});
				return await unpack(data);
			}
			lines += 1;
			if (
				lines > BOX_DISK_LIMITS.progressLines ||
				Buffer.byteLength(line) > HELPER_MAX_PROGRESS_BYTES
			)
				throw unexpected();
			const now = performance.now();
			if (now - taken < BOX_DISK_LIMITS.progressIntervalMs) {
				// a flood is read without holding up everything else this server does
				await setImmediate();
				continue;
			}
			taken = now;
			try {
				o.onProgress?.(out.progress);
			} catch {
				// whoever listens never fails the scan
			}
		}
	} catch (error) {
		if (ended) throw ended;
		if (error instanceof LineError) throw unexpected();
		throw error;
	} finally {
		signal?.removeEventListener("abort", stop);
		for (const timer of timers) clearTimeout(timer);
		stream.destroy();
	}

	async function unpack(data: Buffer): Promise<DiskScanResult> {
		let json: unknown;
		try {
			const text = await gunzipAsync(data, {
				maxOutputLength: BOX_DISK_LIMITS.jsonBytes,
			});
			json = JSON.parse(text.toString("utf8"));
		} catch {
			throw unexpected();
		}
		// before the schema, which goes down a tree by calling itself
		if (!plausible((json as { tree?: unknown } | null)?.tree, root))
			throw unexpected();
		const result = DiskScanResult.safeParse(json);
		if (!result.success || result.data.root !== root) throw unexpected();
		return result.data;
	}
}

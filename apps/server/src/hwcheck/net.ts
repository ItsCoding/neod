import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { BoxConnection } from "@neo/host/box";
import { NeoError, NetTestCount } from "@neo/shared";

// The network part: how fast box 1 and a box talk to each other, once in each direction, through the agent session (the ssh
// connection). That is what is measured and the result says so; it can be lower than the network itself could carry (ssh encrypts
// and has a window of its own). The bytes are random, counted and thrown away.

export interface NetMeasure {
	upBytes: number;
	upMs: number;
	downBytes: number;
	downMs: number;
}

export type NetConn = Pick<BoxConnection, "stream">;

/** The owner cancelled the check while it was measuring. */
export class HwCancelled extends Error {
	constructor() {
		super("Cancelled");
		this.name = "HwCancelled";
	}
}

const CHUNK = 64 * 1024;

/** Box 1 sends for `seconds`; the box counts and says what it counted. */
async function measureUp(
	conn: NetConn,
	seconds: number,
	signal: AbortSignal,
	now: () => number,
): Promise<{ bytes: number; ms: number }> {
	const stream = await conn.stream("net.sink", { seconds }, { signal });
	const chunk = randomBytes(CHUNK);
	const end = now() + seconds * 1000;
	let answer = "";
	stream.on("data", (data: Buffer) => {
		answer += data.toString("utf8");
	});
	const closed = new Promise<void>((resolve) => {
		stream.once("close", () => resolve());
		stream.once("end", () => resolve());
		stream.once("error", () => resolve());
	});
	try {
		while (now() < end && !signal.aborted && !stream.destroyed) {
			if (!stream.write(chunk))
				await new Promise<void>((resolve) => {
					const done = () => {
						stream.off("drain", done);
						stream.off("close", done);
						resolve();
					};
					stream.once("drain", done);
					stream.once("close", done);
				});
		}
		if (signal.aborted) throw new HwCancelled();
		stream.end();
		let wait: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			closed,
			new Promise<void>((resolve) => {
				wait = setTimeout(resolve, 15_000);
			}),
		]);
		clearTimeout(wait);
	} finally {
		stream.destroy();
	}
	const line = answer.split("\n").find((l) => l.trim() !== "");
	let parsed: NetTestCount | null = null;
	try {
		const result = NetTestCount.safeParse(JSON.parse(line ?? ""));
		parsed = result.success ? result.data : null;
	} catch {
		parsed = null;
	}
	if (!parsed)
		throw new NeoError("UNAVAILABLE", "The box did not say what it received");
	return parsed;
}

/** The box sends for `seconds`; box 1 counts. */
async function measureDown(
	conn: NetConn,
	seconds: number,
	signal: AbortSignal,
	now: () => number,
): Promise<{ bytes: number; ms: number }> {
	const stream: Duplex = await conn.stream(
		"net.source",
		{ seconds },
		{ signal },
	);
	let bytes = 0;
	let first: number | null = null;
	let last = now();
	const timer = setTimeout(() => stream.destroy(), (seconds + 10) * 1000);
	try {
		for await (const data of stream) {
			if (signal.aborted) throw new HwCancelled();
			first ??= now();
			bytes += (data as Buffer).length;
			last = now();
		}
	} catch (error) {
		if (error instanceof NeoError || error instanceof HwCancelled) throw error;
		// a stream that broke has still counted what came
	} finally {
		clearTimeout(timer);
		stream.destroy();
	}
	return { bytes, ms: first === null ? 0 : Math.max(0, last - first) };
}

export async function measureNetwork(
	conn: NetConn,
	seconds: number,
	signal: AbortSignal,
	now: () => number = Date.now,
): Promise<NetMeasure> {
	const up = await measureUp(conn, seconds, signal, now);
	const down = await measureDown(conn, seconds, signal, now);
	return {
		upBytes: up.bytes,
		upMs: up.ms,
		downBytes: down.bytes,
		downMs: down.ms,
	};
}

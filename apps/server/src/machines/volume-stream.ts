import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import { NeoError } from "@neo/shared";

// The bytes of a volume on their way from one box to another: hashed and counted as they pass, and ended when they stall,
// take too long or are more than was announced. The move of a machine and the copy of a library image both use it.

/**
 * A volume travels as a stream, and the box that sends it may be taken over or broken: the size is capped by the known size, a
 * stream that does not send for `stallMs` is stopped, and the whole copy may not take longer than `graceMs` plus the time at
 * the slowest speed that is still a copy (`floorBytesPerSecond`).
 */
export interface StreamLimits {
	stallMs: number;
	graceMs: number;
	floorBytesPerSecond: number;
}

export const DEFAULT_LIMITS: StreamLimits = {
	stallMs: 3 * 60_000,
	graceMs: 10 * 60_000,
	floorBytesPerSecond: 2 ** 18,
};

/** What a failure says about the volume and what follows from it. */
export interface StreamWords {
	thing: "disk" | "image";
	/** What follows, after a comma: "so the move was stopped". */
	so: string;
}

const a = (thing: StreamWords["thing"]) =>
	thing === "image" ? "an image" : "a disk";

const MOVE_WATCHED: StreamWords = {
	thing: "disk",
	so: "so the move was stopped and the machine stays where it is",
};
const MOVE_HASHED: StreamWords = {
	thing: "disk",
	so: "so the move was stopped",
};

/**
 * Stops a stream that stalls or takes too long (the stream is destroyed with the reason, which ends the copy). Returns how to stop
 * watching. `lastAt` is when the last bytes came. The words are those of a move unless the caller has its own.
 */
export function watched(
	stream: { destroy(error?: Error): unknown },
	limits: StreamLimits,
	bytes: number,
	lastAt: () => number,
	what: string,
	words: StreamWords = MOVE_WATCHED,
): () => void {
	const started = Date.now();
	const deadline = limits.graceMs + (bytes / limits.floorBytesPerSecond) * 1000;
	const timer = setInterval(
		() => {
			const t = Date.now();
			if (t - lastAt() > limits.stallMs)
				stream.destroy(
					new NeoError(
						"UNAVAILABLE",
						`${what} stopped sending for ${Math.round(limits.stallMs / 1000)} seconds, ${words.so}. Try again when the connection between the boxes is steady (a cable rather than Wi-Fi)`,
					),
				);
			else if (t - started > deadline)
				stream.destroy(
					new NeoError(
						"UNAVAILABLE",
						`${what} takes longer than ${a(words.thing)} of that size may (under ${(limits.floorBytesPerSecond / 1e6).toFixed(2)} MB/s), ${words.so}. Try again over a faster connection between the boxes (a cable rather than Wi-Fi or a VPN)`,
					),
				);
		},
		Math.max(5, Math.min(1000, limits.stallMs / 4)),
	);
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * A stream that passes its bytes on, hashes them and counts them. More than `limit` bytes end it: a box that said a volume is that
 * long does not get to send more (an endless stream would otherwise be stopped by nothing but a cancel).
 */
export function hashing(
	onBytes: (n: number) => void,
	limit: number,
	words: StreamWords = MOVE_HASHED,
) {
	const hash = createHash("sha256");
	let bytes = 0;
	let lastAt = Date.now();
	const stream = new Transform({
		transform(chunk: Buffer, _enc, done) {
			bytes += chunk.length;
			lastAt = Date.now();
			if (bytes > limit) {
				done(
					new NeoError(
						"INVALID",
						`The box sent more bytes of ${a(words.thing)} than it said the ${words.thing} has, ${words.so}`,
					),
				);
				return;
			}
			hash.update(chunk);
			onBytes(chunk.length);
			done(null, chunk);
		},
	});
	return {
		stream,
		digest: () => hash.digest("hex"),
		count: () => bytes,
		lastAt: () => lastAt,
	};
}

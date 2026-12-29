import { open } from "node:fs/promises";
import { type Duplex, type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	AGENT_MAX_LINE_BYTES,
	NeoError,
	parseWireLine,
	VmWriteDone,
} from "@neo/shared";
import { LineReader } from "./lines.js";

// The two ways box 1 moves bytes along a stream session of the agent: to the box (`sendBytes`, with the box's verdict on the line after
// the bytes) and from it (`exactly`, a stream that carries as many bytes as the answer said).

export const unavailable = (message: string): NeoError =>
	new NeoError("UNAVAILABLE", message);

/** A readable that carries exactly `bytes` bytes of `source` and fails with UNAVAILABLE when the box stops sooner. */
export function exactly(
	source: Readable,
	bytes: number,
	what: string,
): Readable {
	let seen = 0;
	const out = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			seen += chunk.length;
			if (seen > bytes)
				done(new NeoError("INTERNAL", `${what} sent more than it said`));
			else done(null, chunk);
		},
		flush(done) {
			done(
				seen === bytes
					? null
					: unavailable(`The connection broke while ${what} was sent`),
			);
		},
	});
	source.on("error", (error) => out.destroy(error));
	// the connection closing without an end (the box went away, or a signal destroyed it) is a broken copy, not a short one
	source.once("close", () => {
		if (!out.writableEnded)
			out.destroy(unavailable(`The connection broke while ${what} was sent`));
	});
	source.pipe(out);
	out.once("close", () => source.destroy());
	return out;
}

/** The same as one buffer: for a `bytes` that was checked against a limit. */
export async function readExactly(
	source: Readable,
	bytes: number,
	what: string,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const chunk of exactly(source, bytes, what))
		parts.push(chunk as Buffer);
	return Buffer.concat(parts);
}

/** Sends the bytes and reads the line after them that says whether the box wrote them. */
export async function sendBytes(
	duplex: Duplex,
	source: Readable,
	bytes: number,
	signal: AbortSignal | undefined,
): Promise<{ kept?: string }> {
	const reader = new LineReader(duplex, AGENT_MAX_LINE_BYTES);
	// the box may say why it stopped taking bytes before they are all sent
	const answer = reader.readLine().then(
		(line) => ({ line }),
		(error: unknown) => ({ line: null as string | null, error }),
	);
	let seen = 0;
	const counter = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			seen += chunk.length;
			if (seen > bytes)
				done(new NeoError("INVALID", "The source gave more bytes than said"));
			else done(null, chunk);
		},
	});
	const sent = pipeline(source, counter, duplex, {
		end: false,
		signal,
	}).then(
		() => ({ sent: true as const }),
		(error: unknown) => ({ error }),
	);
	const first = await Promise.race([answer, sent]);
	let line: string | null;
	if ("line" in first) line = first.line;
	else if ("sent" in first) {
		if (seen !== bytes) {
			duplex.destroy();
			throw new NeoError("INVALID", "The source gave fewer bytes than said");
		}
		line = (await answer).line;
	} else {
		line = await Promise.race([
			answer.then((a) => a.line),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
		]);
		if (signal?.aborted) throw signal.reason ?? new Error("aborted");
		if (line === null) throw first.error;
	}
	if (line === null) throw unavailable("The box went away while data was sent");
	const parsed = parseWireLine(line, VmWriteDone);
	if (!parsed.ok)
		throw new NeoError(
			"INTERNAL",
			"The box answered a write in a way neod does not understand",
		);
	if ("failed" in parsed.value)
		throw new NeoError(
			parsed.value.failed.code,
			parsed.value.failed.message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200),
		);
	const kept = parsed.value.kept?.replace(/[^\x20-\x7e]/g, "?");
	return kept ? { kept } : {};
}

const BLOCK = 4096;
const ZEROS = Buffer.alloc(BLOCK);

/**
 * Writes a stream into a new file and leaves a hole wherever a whole block (4 KiB) of the stream is zeros, so that a disk that is
 * mostly empty on the box takes about the room it takes there (a stream carries every byte, a file need not hold them). The file is as
 * long as the stream. A run of zeros is a hole only when it is at least a block long; everything else is written where it belongs.
 */
export async function writeSparse(
	source: AsyncIterable<Buffer | Uint8Array>,
	path: string,
): Promise<void> {
	const handle = await open(path, "w");
	try {
		let at = 0;
		// how long the file is now: a hole is made by extending the file (some file systems fill the gap when a write lands past the end)
		let end = 0;
		const put = async (data: Buffer, position: number): Promise<void> => {
			if (position > end) await handle.truncate(position);
			await writeAll(handle, data, position);
			end = Math.max(end, position + data.length);
		};
		for await (const part of source) {
			const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
			let from = 0;
			let dataFrom = -1;
			// walk the chunk by blocks: a run of blocks with data is written once, a run of zero blocks is skipped
			for (let pos = 0; pos < chunk.length; pos += BLOCK) {
				const end = Math.min(pos + BLOCK, chunk.length);
				const block = chunk.subarray(pos, end);
				const zero = block.equals(ZEROS.subarray(0, block.length));
				if (!zero && dataFrom < 0) dataFrom = pos;
				if (zero && dataFrom >= 0) {
					await put(chunk.subarray(dataFrom, pos), at + dataFrom);
					dataFrom = -1;
				}
				from = end;
			}
			if (dataFrom >= 0)
				await put(chunk.subarray(dataFrom, from), at + dataFrom);
			at += chunk.length;
		}
		// a stream that ends in zeros leaves the file short of its length: the length is set, the end is a hole
		await handle.truncate(at);
	} finally {
		await handle.close();
	}
}

async function writeAll(
	handle: Awaited<ReturnType<typeof open>>,
	data: Buffer,
	position: number,
): Promise<void> {
	let done = 0;
	while (done < data.length) {
		const { bytesWritten } = await handle.write(
			data,
			done,
			data.length - done,
			position + done,
		);
		done += bytesWritten;
	}
}

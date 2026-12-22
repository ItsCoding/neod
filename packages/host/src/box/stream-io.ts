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
	source.once("error", (error) => out.destroy(error));
	// the connection closing without an end (the box went away, or a signal destroyed it) is a broken copy, not a short one
	source.once("close", () => {
		if (!out.writableEnded)
			out.destroy(unavailable(`The connection broke while ${what} was sent`));
	});
	source.pipe(out);
	out.once("close", () => source.destroy());
	return out;
}

/** Sends the bytes and reads the line after them that says whether the box wrote them. */
export async function sendBytes(
	duplex: Duplex,
	source: Readable,
	bytes: number,
	signal: AbortSignal | undefined,
): Promise<void> {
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
}

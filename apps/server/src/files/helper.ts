// The helper's loop, apart from the process: one request from `stdin`, one answer on `stdout`. The real helper
// (helper-main.ts) and the in-process one (the mock host, the tests) run the same code, so both speak the same protocol.
import { Readable, type Writable } from "node:stream";
import { createOps, mapError, type Ops } from "./ops.js";
import {
	encodeHeader,
	FsError,
	type HelperHeader,
	type HelperRequest,
} from "./protocol.js";

const MAX_REQUEST_BYTES = 64 * 1024;

/** Reads the request line; what follows it on stdin is the request's body. */
async function readRequest(
	stdin: Readable,
): Promise<{ request: HelperRequest; body: AsyncIterable<Uint8Array> }> {
	const chunks = stdin[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
	let buffer = Buffer.alloc(0);
	let at = buffer.indexOf(10);
	while (at < 0) {
		if (buffer.length > MAX_REQUEST_BYTES) {
			throw new FsError("INVALID", "The request is too long");
		}
		const next = await chunks.next();
		if (next.done) throw new FsError("INVALID", "There was no request");
		buffer = Buffer.concat([buffer, next.value]);
		at = buffer.indexOf(10);
	}
	const rest = buffer.subarray(at + 1);
	let request: unknown;
	try {
		request = JSON.parse(buffer.subarray(0, at).toString("utf8"));
	} catch {
		throw new FsError("INVALID", "The request is not valid");
	}
	if (typeof request !== "object" || request === null || !("op" in request)) {
		throw new FsError("INVALID", "The request is not valid");
	}
	async function* body(): AsyncGenerator<Uint8Array> {
		if (rest.length > 0) yield rest;
		for (;;) {
			const next = await chunks.next();
			if (next.done) return;
			yield next.value;
		}
	}
	return { request: request as HelperRequest, body: body() };
}

const write = (stream: Writable, data: string | Uint8Array): Promise<void> =>
	new Promise((resolve, reject) => {
		// A stream destroyed while it holds a chunk never calls back; without this the call never ends.
		const closed = () => reject(new Error("The reader is gone"));
		stream.once("close", closed);
		stream.write(data, (error) => {
			stream.off("close", closed);
			error ? reject(error) : resolve();
		});
	});

/**
 * Serves one request and returns the exit code: 0 when the answer was delivered whole (also an error answer), 1 when
 * the body broke off after the header (the reader sees fewer bytes than the header promised).
 */
export async function serve(
	stdin: Readable,
	stdout: Writable,
	ops: Ops = createOps(),
): Promise<number> {
	let header: HelperHeader;
	let body: AsyncIterable<Uint8Array> | Uint8Array | undefined;
	try {
		const { request, body: requestBody } = await readRequest(stdin);
		const reply = await ops.run(request, requestBody);
		header = { ok: true, result: reply.result };
		body = reply.body;
	} catch (error) {
		const failure = mapError(error, ops.user);
		header = { ok: false, code: failure.code, message: failure.message };
	}
	try {
		await write(stdout, encodeHeader(header));
	} catch {
		// The reader is gone before it got the answer: a body that is never read still has to let go of its file.
		if (body instanceof Readable) body.destroy();
		return 1;
	}
	if (!header.ok || body === undefined) return 0;
	try {
		if (body instanceof Uint8Array) {
			if (body.length > 0) await write(stdout, body);
		} else {
			for await (const chunk of body) await write(stdout, chunk);
		}
		return 0;
	} catch {
		return 1;
	}
}

// Throwaway helper for vm-e2e.test.ts (and the 2b real tests). It is not shipped. It runs INSIDE the dev target with the
// installed release's Node 26 and acts as the browser would against the RUNNING neo.service: the chunked ISO upload
// of ISO_UPLOAD and the tRPC subscriptions (machines.watch, machines.statsLive) over the WebSocket.
//
// Argument: one JSON object { cmd, origin, cookie, csrf, ... } (the cookie never goes to argv of a long-lived
// process other than this one, and nothing is printed except the result line).
//   cmd "upload": { file, name, resume?: boolean }  begin, PUT the file in chunks, finish with the sha256.
//       resume: send one chunk with a wrong offset first (the server answers 409 with the length it holds) and go on
//       from there, as the web does after an interrupted request.
//       Prints { uploadId, jobId, sha256, conflictSeen, chunks }.
//   cmd "watch": { out, seconds } appends one JSON line { at, event } to `out` for every machines.watch event.
//   cmd "stats": { name, timeoutMs } waits for a machines.statsLive point whose cpuPercent is above 0.
// Exit code 0 on success; a message on stderr and exit 1 otherwise.
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, statSync } from "node:fs";
import { open } from "node:fs/promises";

const options = JSON.parse(process.argv[2] ?? "{}");
const BASE = options.base ?? "http://127.0.0.1:8080";
const fail = (why) => {
	console.error(why);
	process.exit(1);
};
const headers = (extra = {}) => ({
	origin: options.origin,
	cookie: options.cookie,
	"x-neo-csrf": options.csrf ?? "",
	...extra,
});

async function mutate(path, body) {
	const response = await fetch(`${BASE}/trpc/${path}`, {
		method: "POST",
		headers: headers({ "content-type": "application/json" }),
		body: JSON.stringify(body),
	});
	const answer = await response.json();
	if (answer.error) throw new Error(`${path}: ${JSON.stringify(answer.error)}`);
	return answer.result.data;
}

async function sha256(file) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

async function upload() {
	const size = statSync(options.file).size;
	const digest = await sha256(options.file);
	const begun = await mutate("iso.upload.begin", {
		name: options.name,
		sizeBytes: size,
	});
	const { uploadId, chunkBytes } = begun;
	const handle = await open(options.file, "r");
	let offset = 0;
	let chunks = 0;
	let conflictSeen = false;
	const put = async (at, bytes) =>
		fetch(`${BASE}/upload/iso/${uploadId}`, {
			method: "PUT",
			headers: headers({
				"content-type": "application/octet-stream",
				"content-length": String(bytes.length),
				"x-neo-offset": String(at),
			}),
			body: bytes,
		});
	try {
		while (offset < size) {
			const length = Math.min(chunkBytes, size - offset);
			const bytes = Buffer.alloc(length);
			await handle.read(bytes, 0, length, offset);
			if (options.resume && chunks === 1 && !conflictSeen) {
				// A request that got lost: the next one claims a later offset than the server holds.
				const lost = await put(offset + 1, bytes);
				if (lost.status !== 409)
					throw new Error(`a wrong offset answered ${lost.status}, not 409`);
				const held = (await lost.json()).receivedBytes;
				if (held !== offset)
					throw new Error(`409 said ${held} bytes, expected ${offset}`);
				conflictSeen = true;
			}
			const response = await put(offset, bytes);
			if (response.status !== 204)
				throw new Error(`chunk at ${offset}: ${response.status}`);
			offset = Number(response.headers.get("x-neo-received"));
			chunks += 1;
		}
	} finally {
		await handle.close();
	}
	const finished = await mutate("iso.upload.finish", {
		uploadId,
		sha256: digest,
	});
	console.log(
		JSON.stringify({
			uploadId,
			jobId: finished.jobId,
			sha256: digest,
			conflictSeen,
			chunks,
		}),
	);
}

/** Opens the tRPC WebSocket, subscribes, and hands each event to `onEvent(event, close)`. */
function subscribe(path, input, onEvent, onTimeout, timeoutMs) {
	const ws = new WebSocket(`${BASE.replace("http", "ws")}/trpc`, {
		headers: { origin: options.origin, cookie: options.cookie },
	});
	const timer = setTimeout(() => onTimeout(), timeoutMs);
	const close = (code) => {
		clearTimeout(timer);
		ws.close();
		process.exit(code);
	};
	ws.addEventListener("error", () => fail("websocket error"));
	// A server that ends the subscription ends this client too, so a test can see that the watch is gone.
	ws.addEventListener("close", () => fail("websocket closed by the server"));
	ws.addEventListener("open", () =>
		ws.send(
			JSON.stringify({
				id: 1,
				method: "subscription",
				params: { path, input },
			}),
		),
	);
	ws.addEventListener("message", (message) => {
		const text = String(message.data);
		// The server's keep-alive (app.ts: pings every 30 s, closes a socket that does not answer within 5 s) as tRPC's own client
		// answers it. Without this the client threw on "PING" and the watch was dead after 30 s, whatever happened to the server.
		if (text === "PING") {
			ws.send("PONG");
			return;
		}
		const reply = JSON.parse(text);
		if (reply.error) fail(JSON.stringify(reply.error));
		const event = reply.result?.data;
		if (event !== undefined) onEvent(event, close);
	});
}

try {
	if (options.cmd === "upload") await upload();
	else if (options.cmd === "watch")
		subscribe(
			"machines.watch",
			undefined,
			(event) =>
				appendFileSync(
					options.out,
					`${JSON.stringify({ at: Date.now(), event })}\n`,
				),
			() => process.exit(0),
			(options.seconds ?? 3600) * 1000,
		);
	else if (options.cmd === "stats")
		subscribe(
			"machines.statsLive",
			{ name: options.name },
			(event, close) => {
				const points = event.kind === "snapshot" ? event.points : [event.point];
				const hit = points.find((p) => (p.cpuPercent ?? 0) > 0);
				if (hit) {
					console.log(JSON.stringify(hit));
					close(0);
				}
			},
			() => fail("no cpu reading above 0 in time"),
			options.timeoutMs ?? 120_000,
		);
	else fail(`unknown command ${options.cmd}`);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}

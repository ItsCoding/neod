// Throwaway helper for desktop-forward-auth.spike.test.ts (not shipped). Runs INSIDE the dev target with the release's Node.
// A raw HTTPS/1.1 client for the gateway on 127.0.0.1:443 that sends exactly the headers a test names, including repeated
// ones (two Cookie lines) and spoofed ones, and a minimal WebSocket client. Reads { ca, specs } as JSON from stdin and
// prints one JSON array of results (same order as the specs).
//
// spec: { id, kind: "http" | "ws" | "perf", host, servername?, path?, method?, headers?: [[name, value], ...],
//         body?: { text } | { bytes }, chunked?: boolean, timeoutMs?,
//         ws?: { messages?: [{ text, afterMs }], waitMs?, after?: [{ ms, url, method }] },
//         perf?: { n } }
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";

const input = JSON.parse(readFileSync(0, "utf8"));
const ca = readFileSync(input.ca);

function baseOptions(spec, headers, agent) {
	return {
		host: "127.0.0.1",
		port: 443,
		method: spec.method ?? "GET",
		path: spec.path ?? "/",
		servername: spec.servername ?? spec.host,
		ca,
		setHost: false,
		agent,
		headers: [["Host", spec.host], ...headers].flat(),
	};
}

function headerMap(rawHeaders) {
	const map = {};
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i].toLowerCase();
		map[name] = [...(map[name] ?? []), rawHeaders[i + 1]];
	}
	return map;
}

function http(spec, agent = false) {
	return new Promise((resolve) => {
		const headers = [...(spec.headers ?? [])];
		const body = spec.body;
		const bodyLength = body?.text
			? Buffer.byteLength(body.text)
			: (body?.bytes ?? 0);
		if (body && !spec.chunked) headers.push(["Content-Length", bodyLength]);
		const started = process.hrtime.bigint();
		const req = https.request(baseOptions(spec, headers, agent), (res) => {
			const hash = createHash("sha256");
			let length = 0;
			let text = "";
			res.on("data", (chunk) => {
				hash.update(chunk);
				length += chunk.length;
				if (text.length < 4000) text += chunk.toString("utf8");
			});
			res.on("end", () =>
				resolve({
					id: spec.id,
					status: res.statusCode,
					rawHeaders: res.rawHeaders,
					headers: headerMap(res.rawHeaders),
					bodyLength: length,
					bodySha256: hash.digest("hex"),
					body: text.slice(0, 4000),
					ms: Number(process.hrtime.bigint() - started) / 1e6,
				}),
			);
			res.on("error", (error) =>
				resolve({ id: spec.id, error: String(error) }),
			);
		});
		req.setTimeout(spec.timeoutMs ?? 20_000, () =>
			req.destroy(new Error("timeout")),
		);
		req.on("error", (error) =>
			resolve({
				id: spec.id,
				error: String(error),
				ms: Number(process.hrtime.bigint() - started) / 1e6,
			}),
		);
		if (body?.text) req.write(body.text);
		else if (body?.bytes) {
			const chunk = Buffer.alloc(64 * 1024, 0x62);
			let left = body.bytes;
			while (left > 0) {
				const n = Math.min(left, chunk.length);
				req.write(chunk.subarray(0, n));
				left -= n;
			}
		}
		req.end();
	});
}

function maskedFrame(text) {
	const payload = Buffer.from(text);
	const mask = randomBytes(4);
	const masked = Buffer.from(payload);
	for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
	return Buffer.concat([
		Buffer.from([0x81, 0x80 | payload.length]),
		mask,
		masked,
	]);
}

function* serverFrames(buffer) {
	let offset = 0;
	while (buffer.length - offset >= 2) {
		const opcode = buffer[offset] & 0x0f;
		let length = buffer[offset + 1] & 0x7f;
		let at = offset + 2;
		if (length === 126) {
			if (buffer.length < at + 2) return;
			length = buffer.readUInt16BE(at);
			at += 2;
		}
		if (buffer.length < at + length) return;
		yield { opcode, text: buffer.subarray(at, at + length).toString("utf8") };
		offset = at + length;
	}
}

function ws(spec) {
	return new Promise((resolve) => {
		const key = randomBytes(16).toString("base64");
		const headers = [
			["Connection", "Upgrade"],
			["Upgrade", "websocket"],
			["Sec-WebSocket-Version", "13"],
			["Sec-WebSocket-Key", key],
			...(spec.headers ?? []),
		];
		const settings = spec.ws ?? {};
		const req = https.request(baseOptions(spec, headers, false));
		const started = Date.now();
		req.setTimeout(spec.timeoutMs ?? 20_000, () =>
			req.destroy(new Error("timeout")),
		);
		req.on("error", (error) => resolve({ id: spec.id, error: String(error) }));
		req.on("response", (res) => {
			// not an upgrade: the gateway (or the listener) answered with an ordinary response
			let text = "";
			res.on("data", (chunk) => {
				if (text.length < 4000) text += chunk.toString("utf8");
			});
			res.on("end", () =>
				resolve({
					id: spec.id,
					status: res.statusCode,
					headers: headerMap(res.rawHeaders),
					body: text,
				}),
			);
		});
		req.on("upgrade", (res, socket, head) => {
			const frames = [];
			let pending = Buffer.from(head);
			let closedByPeer = false;
			const take = () => {
				for (const f of serverFrames(pending)) frames.push(f.text);
				pending = Buffer.alloc(0);
			};
			take();
			socket.on("data", (chunk) => {
				pending = Buffer.concat([pending, chunk]);
				take();
			});
			socket.on("close", () => {
				closedByPeer = true;
			});
			socket.on("error", () => {});
			for (const m of settings.messages ?? [])
				setTimeout(() => {
					if (!socket.destroyed) socket.write(maskedFrame(m.text));
				}, m.afterMs ?? 0);
			for (const a of settings.after ?? [])
				setTimeout(() => {
					fetch(a.url, { method: a.method ?? "POST" }).catch(() => {});
				}, a.ms);
			setTimeout(() => {
				const result = {
					id: spec.id,
					status: res.statusCode,
					accept: res.headers["sec-websocket-accept"],
					expectedAccept: createHash("sha1")
						.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
						.digest("base64"),
					headers: headerMap(res.rawHeaders),
					frames,
					closedByPeer,
					ms: Date.now() - started,
				};
				socket.destroy();
				resolve(result);
			}, settings.waitMs ?? 500);
		});
		req.end();
	});
}

async function perf(spec) {
	const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
	const n = spec.perf?.n ?? 200;
	const times = [];
	for (let i = 0; i < n + 10; i++) {
		const r = await http({ ...spec, kind: "http" }, agent);
		if (r.error || r.status !== 200)
			return { id: spec.id, error: r.error ?? `status ${r.status}` };
		if (i >= 10) times.push(r.ms);
	}
	agent.destroy();
	times.sort((a, b) => a - b);
	const at = (p) =>
		times[Math.min(times.length - 1, Math.floor(times.length * p))];
	return {
		id: spec.id,
		n,
		p50: at(0.5),
		p95: at(0.95),
		mean: times.reduce((a, b) => a + b, 0) / times.length,
	};
}

const results = [];
for (const spec of input.specs) {
	if (spec.kind === "ws") results.push(await ws(spec));
	else if (spec.kind === "perf") results.push(await perf(spec));
	else results.push(await http(spec));
}
console.log(JSON.stringify(results));

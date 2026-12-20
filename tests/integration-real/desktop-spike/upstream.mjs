// Throwaway helper for desktop-forward-auth.spike.test.ts (not shipped). Runs INSIDE the dev target with the release's Node.
// The "app" behind the gateway: echoes what it received (method, url, headers, body size and hash), serves a WebSocket
// that sends the upgrade request's headers as its first frame and echoes every text frame, and counts everything it is
// asked, so a test can prove that a denied request never reached it.
//   node upstream.mjs <bind address> <port> <control port>
// Control (127.0.0.1:<control port>): GET /stats, POST /reset.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const [bind, port, controlPort] = process.argv.slice(2);

const stats = { requests: 0, upgrades: 0, last: null, log: [] };

function remember(record) {
	stats.last = record;
	stats.log.push({ method: record.method, url: record.url });
	if (stats.log.length > 500) stats.log.shift();
}

const server = createServer(async (req, res) => {
	stats.requests += 1;
	const hash = createHash("sha256");
	let length = 0;
	for await (const chunk of req) {
		hash.update(chunk);
		length += chunk.length;
	}
	const record = {
		method: req.method,
		url: req.url,
		headers: req.headers,
		rawHeaders: req.rawHeaders,
		body: { length, sha256: hash.digest("hex") },
	};
	remember(record);
	const url = new URL(req.url, "http://upstream.invalid");
	switch (url.pathname) {
		case "/frame/xfo-deny":
			res.setHeader("X-Frame-Options", "DENY");
			break;
		case "/frame/xfo-same":
			res.setHeader("X-Frame-Options", "SAMEORIGIN");
			break;
		case "/frame/csp-own":
			res.setHeader("Content-Security-Policy", "default-src 'self'");
			break;
		case "/frame/csp-none":
			res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
			break;
		case "/frame/csp-panel":
			res.setHeader(
				"Content-Security-Policy",
				"frame-ancestors https://neo.lab.example.test",
			);
			break;
		case "/frame/xfo-and-csp":
			res.setHeader("X-Frame-Options", "SAMEORIGIN");
			res.setHeader("Content-Security-Policy", "default-src 'self'");
			break;
		case "/set-cookie":
			res.setHeader("Set-Cookie", ["app=1; Path=/", "theme=dark; Path=/"]);
			break;
		case "/big": {
			const mb = Number(url.searchParams.get("mb") ?? "1");
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-length": String(mb * 1024 * 1024),
			});
			const chunk = Buffer.alloc(1024 * 1024, 0x61);
			let sent = 0;
			const write = () => {
				while (sent < mb) {
					sent += 1;
					if (!res.write(chunk)) return void res.once("drain", write);
				}
				res.end();
			};
			write();
			return;
		}
		default:
	}
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify(record));
});

// ---- a minimal WebSocket server (text frames up to 64 KiB, enough for the spike) ----

function frame(text) {
	const payload = Buffer.from(text);
	const head =
		payload.length < 126
			? Buffer.from([0x81, payload.length])
			: Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
	return Buffer.concat([head, payload]);
}

function* clientFrames(buffer) {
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
		if (buffer.length < at + 4 + length) return;
		const mask = buffer.subarray(at, at + 4);
		const data = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
		for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
		yield { opcode, text: data.toString("utf8") };
		offset = at + 4 + length;
	}
}

server.on("upgrade", (req, socket) => {
	stats.upgrades += 1;
	remember({ method: req.method, url: req.url, headers: req.headers });
	const key = req.headers["sec-websocket-key"];
	if (!key) return socket.destroy();
	const accept = createHash("sha1")
		.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
		.digest("base64");
	socket.write(
		`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	socket.write(frame(JSON.stringify({ headers: req.headers, url: req.url })));
	let pending = Buffer.alloc(0);
	socket.on("data", (chunk) => {
		pending = Buffer.concat([pending, chunk]);
		for (const f of clientFrames(pending)) {
			if (f.opcode === 8) return socket.end();
			if (f.opcode === 1) socket.write(frame(`echo:${f.text}`));
		}
		pending = Buffer.alloc(0);
	});
	socket.on("error", () => {});
});

server.listen(Number(port), bind, () =>
	console.log(`upstream on ${bind}:${port}`),
);

createServer((req, res) => {
	if (req.method === "POST" && req.url === "/reset") {
		stats.requests = 0;
		stats.upgrades = 0;
		stats.last = null;
		stats.log = [];
		res.end("ok");
		return;
	}
	res.setHeader("content-type", "application/json");
	res.end(JSON.stringify(stats));
}).listen(Number(controlPort), "127.0.0.1");

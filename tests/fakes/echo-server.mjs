// A tiny upstream for the gateway tests: answers every request with the headers it saw, as JSON, and echoes the path.
// node echo-server.mjs <port> [<bind address>]. WebSocket upgrades are accepted and echo what they receive.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? "9100");
const host = process.argv[3] ?? "0.0.0.0";

const server = createServer((req, res) => {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			method: req.method,
			url: req.url,
			peer: req.socket.remoteAddress,
			headers: req.headers,
		}),
	);
});

server.on("upgrade", (req, socket) => {
	const key = req.headers["sec-websocket-key"];
	if (!key) return socket.destroy();
	const accept = createHash("sha1")
		.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
		.digest("base64");
	socket.write(
		`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	// not a framed echo: the raw bytes go back, which is enough to prove the tunnel stays open
	socket.on("data", (chunk) => socket.write(chunk));
	socket.on("error", () => {});
});

server.listen(port, host, () => console.log(`echo on ${host}:${port}`));

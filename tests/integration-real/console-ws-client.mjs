// Throwaway helper for console.test.ts. It is not shipped. It runs INSIDE the dev target with the installed release's
// Node and `ws`, and does what noVNC does against the RUNNING neo service: one WebSocket to /ws/console/<name>, the RFB
// handshake (spike probe 04) over its binary frames.
//
// Argument: one JSON object { url, origin, cookie, headers?, rfb?: boolean, destroy?: string, closeWaitMs?: number }.
//   rfb: do the RFB 3.8 handshake and read ServerInit.   destroy: a domain to `virsh destroy` once the handshake is done.
//   closeWaitMs: how long to wait for the server to close the socket (0: close it ourselves at once).
// Prints one JSON line: { status, opened, closeCode, closeReason, banner, security, result, size, name, bytesAfter }.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const WebSocket = createRequire(
	`${realpathSync("/opt/neo/current/app/node_modules/@fastify/websocket")}/package.json`,
)("ws");

const options = JSON.parse(process.argv[2] ?? "{}");
// wss through the gateway: the URL names the address, the certificate is for the name (tls.servername), the CA is a file.
const tls = options.tls
	? {
			servername: options.tls.servername,
			ca: options.tls.caFile ? readFileSync(options.tls.caFile) : undefined,
		}
	: {};
let buffer = Buffer.alloc(0);
let opened = false;
let status;
let closeReason = "";
const ws = new WebSocket(options.url, ["binary"], {
	headers: {
		origin: options.origin,
		cookie: options.cookie,
		...options.headers,
	},
	...tls,
});
let resolveClosed;
const closed = new Promise((resolve) => {
	resolveClosed = resolve;
	ws.on("close", (code, reason) => {
		closeReason = reason.toString();
		resolve(code);
	});
});
// A refusal before the upgrade (a foreign Origin: 403) is no WebSocket at all, so there is no close event.
ws.on("unexpected-response", (req, res) => {
	status = res.statusCode;
	req.destroy();
	resolveClosed(null);
});
ws.on("error", () => {});
ws.on("open", () => {
	opened = true;
});
ws.on("message", (data, isBinary) => {
	if (isBinary) buffer = Buffer.concat([buffer, data]);
});
const until = async (check, ms) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await sleep(25);
	}
	return check();
};
const take = async (n, ms = 15_000) => {
	if (!(await until(() => buffer.length >= n, ms))) return null;
	const out = buffer.subarray(0, n);
	buffer = buffer.subarray(n);
	return out;
};

const out = { status: null, opened: false };
// Either the first bytes arrive or the socket closes (a refusal).
await Promise.race([until(() => buffer.length >= 12, 20_000), closed]);
if (opened && options.rfb && buffer.length >= 12) {
	out.banner = (await take(12))?.toString("latin1") ?? null;
	ws.send(Buffer.from("RFB 003.008\n"));
	const types = await take(2);
	out.security = types ? [...types] : null;
	ws.send(Buffer.from([1]));
	const result = await take(4);
	out.result = result ? [...result] : null;
	ws.send(Buffer.from([1]));
	const head = await take(24);
	if (head) {
		out.size = [head.readUInt16BE(0), head.readUInt16BE(2)];
		const name = await take(head.readUInt32BE(20));
		out.name = name?.toString("utf8") ?? null;
	}
}
if (options.destroy) {
	execFileSync(
		"virsh",
		["-c", "qemu:///system", "destroy", "--domain", options.destroy],
		{
			stdio: "ignore",
		},
	);
}
let closeCode;
if (ws.readyState === WebSocket.OPEN && !options.closeWaitMs) {
	ws.close();
	closeCode = await closed;
} else if (ws.readyState === WebSocket.OPEN) {
	closeCode = await Promise.race([
		closed,
		sleep(options.closeWaitMs).then(() => "open"),
	]);
	if (closeCode === "open") {
		ws.terminate();
		await closed;
	}
} else {
	closeCode = await closed;
}
console.log(
	JSON.stringify({
		...out,
		status: status ?? null,
		opened,
		closeCode,
		closeReason,
	}),
);
process.exit(0);

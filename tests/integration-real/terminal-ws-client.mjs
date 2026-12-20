// Throwaway helper for terminal.test.ts. It is not shipped. It runs INSIDE the dev target with the installed release's
// Node and `ws`, and does what a browser does against the RUNNING neo service: one WebSocket to /ws/terminal/<id>.
//
// Argument: one JSON object { url, origin, cookie, headers?, steps: [...], end: "close" | "terminate" }.
//   steps: { send: "text" } types it, { json: {...} } sends a control frame, { expect: "needle", ms? } waits for the
//   needle in the output, { expectClip: "needle", ms? } waits for a `clipboard` frame whose text has it, { wait: ms }.
// Prints one JSON line: { opened, closeCode, hello, expected: [bool...], clipboard, frameTypes, rawOsc52, text }.
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

// pnpm links packages: resolve from the real directory, where `ws` is a sibling.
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
const chunks = [];
const frames = [];
let opened = false;
const ws = new WebSocket(options.url, {
	headers: {
		origin: options.origin,
		cookie: options.cookie,
		...options.headers,
	},
	...tls,
});
const closed = new Promise((resolve) =>
	ws.on("close", (code) => resolve(code)),
);
ws.on("error", () => {});
ws.on("open", () => {
	opened = true;
});
ws.on("message", (data, isBinary) => {
	if (isBinary) chunks.push(data);
	else frames.push(JSON.parse(data.toString()));
});
const text = () => Buffer.concat(chunks).toString("utf8");
const until = async (check, ms) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await sleep(50);
	}
	return check();
};

const expected = [];
// Either the first frame arrives or the socket closes (a refusal).
await Promise.race([until(() => frames.length > 0, 10_000), closed]);
const hello = frames.find((f) => f.t === "hello");
if (opened && hello) {
	for (const step of options.steps ?? []) {
		if (step.send !== undefined) ws.send(Buffer.from(step.send));
		else if (step.json) ws.send(JSON.stringify(step.json));
		else if (step.wait) await sleep(step.wait);
		else if (step.expectClip !== undefined) {
			expected.push(
				await until(
					() =>
						frames.some(
							(f) =>
								f.t === "clipboard" && f.entry.text.includes(step.expectClip),
						),
					step.ms ?? 15_000,
				),
			);
		} else if (step.expect !== undefined) {
			expected.push(
				await until(() => text().includes(step.expect), step.ms ?? 15_000),
			);
		}
	}
}
let closeCode;
if (options.end === "terminate") {
	ws.terminate();
	closeCode = await closed;
} else if (ws.readyState === WebSocket.OPEN) {
	ws.close();
	closeCode = await closed;
} else {
	closeCode = await closed;
}
console.log(
	JSON.stringify({
		opened,
		closeCode,
		hello: hello
			? {
					role: hello.role,
					sessionId: hello.sessionId,
					gapMs: hello.replay?.gapMs ?? null,
				}
			: null,
		errors: frames.filter((f) => f.t === "error").map((f) => f.message ?? f),
		expected,
		// Clipboard frames as they arrived, in order, and whether the raw OSC 52 also reached the browser's terminal.
		clipboard: frames
			.filter((f) => f.t.startsWith("clipboard"))
			.map((f) => (f.t === "clipboard" ? f.entry.text : f)),
		frameTypes: frames.map((f) => f.t),
		rawOsc52: Buffer.concat(chunks).includes("\u001b]52;"),
		text: text().slice(-4000),
	}),
);
process.exit(0);

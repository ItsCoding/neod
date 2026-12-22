// Throwaway helper for logs.test.ts. It is not shipped. It runs INSIDE the dev target with the installed release's
// Node 26 and acts as the browser would against the RUNNING neo.service: the tRPC subscription `docker.logs.stream`
// over the WebSocket.
//
// Argument: one JSON object { origin, cookie, input, durationMs } (the cookie goes to this process only). It prints one
// JSON line { at, event } for every event (`at` is the arrival time in epoch ms) or { at, error } for an error frame,
// and leaves after `durationMs` or after an error. Exit code 0; a message on stderr and exit 1 when the socket fails.

import { openTrpcSocket } from "./trpc-ws.mjs";

const options = JSON.parse(process.argv[2] ?? "{}");
const BASE = options.base ?? "http://127.0.0.1:8080";
const fail = (why) => {
	console.error(why);
	process.exit(1);
};

const ws = openTrpcSocket(
	{ base: BASE, origin: options.origin, cookie: options.cookie },
	onReply,
);
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () => {
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: "docker.logs.stream", input: options.input },
		}),
	);
	setTimeout(() => {
		ws.close();
		process.exit(0);
	}, options.durationMs ?? 5000);
});
function onReply(reply) {
	if (reply.error) {
		console.log(JSON.stringify({ at: Date.now(), error: reply.error }));
		ws.close();
		process.exit(0);
	}
	const event = reply.result?.data;
	if (event !== undefined)
		console.log(JSON.stringify({ at: Date.now(), event }));
}

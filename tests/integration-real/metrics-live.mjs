// Throwaway helper for the real-host tests, run inside the dev target with the release's own node. It opens the
// metrics.live subscription over the WebSocket, as the web app does, and waits for a fresh sample (a "delta", which
// means the host metrics were read from /proc under the unit's sandbox). It prints "delta" and exits 0, or the error
// and exits 1. The session cookie comes from the environment, never from argv.
import { openTrpcSocket } from "./trpc-ws.mjs";

const ws = openTrpcSocket(
	{
		base: "http://127.0.0.1:8080",
		origin: "http://localhost:8080",
		cookie: process.env.NEO_COOKIE,
	},
	onReply,
);
const fail = (why) => {
	console.error(why);
	process.exit(1);
};
setTimeout(() => fail("no fresh metrics sample within 30 s"), 30_000);
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () =>
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: "metrics.live" },
		}),
	),
);
function onReply(reply) {
	if (reply.error) fail(JSON.stringify(reply.error));
	const event = reply.result?.data;
	if (event?.kind !== "delta") return;
	if (!event.sample) fail("empty sample");
	console.log("delta");
	process.exit(0);
}

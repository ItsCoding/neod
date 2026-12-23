// Throwaway helper for process-history.test.ts. It is not shipped. It runs INSIDE the dev target with the installed
// release's Node 26 and acts as the Processes tab would: the tRPC subscription `processes.overview` over the WebSocket.
//
// Argument: one JSON object { origin, cookie, durationMs } (the cookie goes to this process only). It prints one JSON line
// per event, with the process rows cut to those that have a network number, and leaves after `durationMs` or after an error.

import { openTrpcSocket } from "./trpc-ws.mjs";

const options = JSON.parse(process.argv[2] ?? "{}");
const fail = (why) => {
	console.error(why);
	process.exit(1);
};

const ws = openTrpcSocket(
	{
		base: "http://127.0.0.1:8080",
		origin: options.origin,
		cookie: options.cookie,
	},
	(reply) => {
		if (reply.error) fail(JSON.stringify(reply.error));
		const event = reply.result?.data;
		if (event?.kind !== "sample") return;
		console.log(
			JSON.stringify(
				event.processes
					.filter((p) => p.net !== null)
					.map((p) => ({ app: p.app.name, name: p.name, net: p.net })),
			),
		);
	},
);
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () => {
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: "processes.overview", input: { view: "processes" } },
		}),
	);
	setTimeout(() => {
		ws.close();
		process.exit(0);
	}, options.durationMs);
});

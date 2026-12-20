// Throwaway helper for docker-e2e.test.ts. It is not shipped. It runs INSIDE the dev target with the installed release's
// Node 26 and acts as the browser would against the RUNNING neo.service: one tRPC subscription over the WebSocket.
//
// Argument: one JSON object { origin, cookie, path, input?, durationMs?, stopOnFinal? } (the cookie goes to this process only).
// It prints one JSON line { at, data } for every event (`at` is the arrival time in epoch ms) or { at, error } for an error
// frame, and leaves after `durationMs` (default 5000), after an error, or, with `stopOnFinal`, after the event whose
// `final` is true (jobs.logTail). Exit code 0; a message on stderr and exit 1 when the socket fails.
//   stacks.watch    snapshot, then upserts and removals of stacks
//   jobs.logTail    { id, fromLine } pieces { lines, nextLine, final }
//   docker.logs.stream  { stack, tail } snapshot, then lines

const options = JSON.parse(process.argv[2] ?? "{}");
const BASE = options.base ?? "http://127.0.0.1:8080";
const fail = (why) => {
	console.error(why);
	process.exit(1);
};

const ws = new WebSocket(`${BASE.replace("http", "ws")}/trpc`, {
	headers: { origin: options.origin, cookie: options.cookie },
});
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () => {
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: options.path, input: options.input ?? undefined },
		}),
	);
	setTimeout(() => {
		ws.close();
		process.exit(0);
	}, options.durationMs ?? 5000);
});
ws.addEventListener("message", (message) => {
	const reply = JSON.parse(String(message.data));
	if (reply.error) {
		console.log(JSON.stringify({ at: Date.now(), error: reply.error }));
		ws.close();
		process.exit(0);
	}
	const data = reply.result?.data;
	if (data === undefined) return;
	console.log(JSON.stringify({ at: Date.now(), data }));
	if (options.stopOnFinal && data.final) {
		ws.close();
		process.exit(0);
	}
});

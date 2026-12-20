// Throwaway helper for stack-deploy.test.ts. It is not shipped. It runs INSIDE the dev target with the installed
// release's Node 26 and acts as the browser would against the RUNNING neo.service: the tRPC subscription `jobs.logTail`
// over the WebSocket.
//
// Argument: one JSON object { cmd, origin, cookie, id, fromLine?, timeoutMs? } (the cookie goes to this process only).
//   cmd "logtail": subscribes to the log of job `id` from line `fromLine` and prints one JSON line
//       { lines, nextLine, final } for every piece, until the piece with final: true.
// Exit code 0 on success; a message on stderr and exit 1 otherwise.

const options = JSON.parse(process.argv[2] ?? "{}");
const BASE = options.base ?? "http://127.0.0.1:8080";
const fail = (why) => {
	console.error(why);
	process.exit(1);
};

if (options.cmd !== "logtail") fail(`unknown command ${options.cmd}`);

const ws = new WebSocket(`${BASE.replace("http", "ws")}/trpc`, {
	headers: { origin: options.origin, cookie: options.cookie },
});
const timer = setTimeout(
	() => fail("the log did not end in time"),
	options.timeoutMs ?? 600_000,
);
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () =>
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: {
				path: "jobs.logTail",
				input: { id: options.id, fromLine: options.fromLine ?? 0 },
			},
		}),
	),
);
ws.addEventListener("message", (message) => {
	const reply = JSON.parse(String(message.data));
	if (reply.error) fail(JSON.stringify(reply.error));
	const piece = reply.result?.data;
	if (piece === undefined) return;
	console.log(JSON.stringify(piece));
	if (piece.final) {
		clearTimeout(timer);
		ws.close();
		process.exit(0);
	}
});

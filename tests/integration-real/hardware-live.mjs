// Throwaway helper for the real-host tests, run inside the dev target with the release's own node. It opens the
// activity.hardware.live subscription over the WebSocket, as the Hardware tab does, waits for two readings (the second one has
// the rates) and prints the second as one line of JSON, then exits 0; or it prints the error and exits 1. The session cookie
// comes from the environment, never from argv.
const ws = new WebSocket("ws://127.0.0.1:8080/trpc", {
	headers: { origin: "http://localhost:8080", cookie: process.env.NEO_COOKIE },
});
const fail = (why) => {
	console.error(why);
	process.exit(1);
};
setTimeout(() => fail("no second hardware reading within 45 s"), 45_000);
ws.addEventListener("error", () => fail("websocket error"));
ws.addEventListener("open", () =>
	ws.send(
		JSON.stringify({
			id: 1,
			method: "subscription",
			params: { path: "activity.hardware.live" },
		}),
	),
);
let seen = 0;
ws.addEventListener("message", (message) => {
	const reply = JSON.parse(String(message.data));
	if (reply.error) fail(JSON.stringify(reply.error));
	const live = reply.result?.data;
	if (!live || reply.result?.type === "started") return;
	seen += 1;
	if (seen < 2) return;
	console.log(JSON.stringify(live));
	process.exit(0);
});

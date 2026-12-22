// The raw tRPC WebSocket of the real-host test clients (docker-e2e, logs, stack-deploy, metrics, hardware, vm-e2e), written once.
// Not shipped. It runs INSIDE the dev target with the installed release's Node 26 (global WebSocket), next to the client that
// imports it: a test that copies a client into the target copies this file to the same folder.
//
// The server keeps the socket alive the way tRPC's own client expects (app.ts, `keepAlive`): after 30 s without a message it sends
// the text "PING" and closes the socket when "PONG" does not come back within 5 s. A client that does not answer is cut off about
// 35 s after its last message, whatever the server is doing, and a test that watched something for longer saw it stop for no
// reason. This module answers the PING and hands everything else, parsed, to the caller.

/**
 * Opens `<base>/trpc` as the browser would (origin and session cookie in the headers) and hands every reply to `onReply`
 * (parsed JSON). The keep-alive PING is answered here and never reaches `onReply`.
 */
export function openTrpcSocket({ base, origin, cookie }, onReply) {
	const ws = new WebSocket(`${base.replace("http", "ws")}/trpc`, {
		headers: { origin, cookie },
	});
	ws.addEventListener("message", (message) => {
		const text = String(message.data);
		if (text === "PING") {
			ws.send("PONG");
			return;
		}
		onReply(JSON.parse(text));
	});
	return ws;
}

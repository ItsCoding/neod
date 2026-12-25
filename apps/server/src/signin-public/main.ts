import { z } from "zod";
import { listenOn, listenTargetOf } from "../listen-fd.js";
import { SocketSignInApi } from "./api-client.js";
import { createSignInServer } from "./server.js";

// The entry of neo-signin-public.service, the sign-in for apps as anyone reaches it. It listens on the one socket systemd
// passes it, holds no database and no secret of its own, and asks neod for everything over neod's socket. Its environment:
//  NEO_SIGNIN_PUBLIC_PORT  tests and development only: listen on this loopback port instead (never set by the unit)
//  NEO_SIGNIN_API_SOCKET   neod's internal socket (default /run/neo-signin/api.sock)

const env = z
	.object({
		NEO_SIGNIN_PUBLIC_PORT: z.coerce
			.number()
			.int()
			.min(1)
			.max(65535)
			.optional(),
		LISTEN_FDS: z.string().optional(),
		LISTEN_PID: z.string().optional(),
		NEO_SIGNIN_API_SOCKET: z
			.string()
			.min(1)
			.default("/run/neo-signin/api.sock"),
	})
	.parse(process.env);

/** How often neod is asked for the configuration when there is one, and while there is none. */
const REFRESH_MS = 30_000;
const RETRY_MS = 3_000;

const target = listenTargetOf(env, process.pid, "NEO_SIGNIN_PUBLIC_PORT");
const api = new SocketSignInApi(env.NEO_SIGNIN_API_SOCKET);
const app = await createSignInServer({
	api,
	// the gateway is the only peer of the socket systemd passes; on the test port it is the loopback peer
	trustForwardedFrom: target.kind === "fd" ? "unix" : "loopback",
});

let timer: NodeJS.Timeout | undefined;
async function poll(): Promise<void> {
	const ready = await app.refresh();
	timer = setTimeout(() => void poll(), ready ? REFRESH_MS : RETRY_MS);
}

async function shutdown(): Promise<void> {
	if (timer) clearTimeout(timer);
	try {
		await app.close();
	} finally {
		api.close();
		process.exit(0);
	}
}
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => void shutdown());
}

await listenOn(app, target);
await poll();

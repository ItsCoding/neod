import { z } from "zod";
import { listenOn, listenTargetOf } from "../../listen-fd.js";
import { SocketApi } from "./api-client.js";
import { createPublicServer } from "./server.js";

// The entry of neo-drop-public.service (a systemd unit with DynamicUser, no state and no secret of its own). It listens on the one
// socket systemd passes it (neo-drop-public.socket: LISTEN_FDS, the socket Caddy dials), and it has no network at all. Its environment:
//  NEO_DROP_PUBLIC_PORT  tests and development only: listen on this loopback port instead (never set by the unit; verify.sh checks)
//  NEO_DROP_API_SOCKET   neo's internal socket (default /run/neo-drop/api.sock)
//  NEO_DROP_HOSTNAME     the hostname to answer for until neo has said (optional); neo's answer from /config replaces it
//  NEO_DROP_PUBLIC_CHUNK_BYTES  the size of the chunks the upload page sends (tests only; default 8 MiB, at most 50 MiB)
//  NEO_DROP_ORIGIN_HTTP  "1": a room's WebSocket also takes an http page (tests only; the browser tests run on loopback without TLS)

const env = z
	.object({
		NEO_DROP_PUBLIC_PORT: z.coerce.number().int().min(1).max(65535).optional(),
		LISTEN_FDS: z.string().optional(),
		LISTEN_PID: z.string().optional(),
		NEO_DROP_API_SOCKET: z.string().min(1).default("/run/neo-drop/api.sock"),
		NEO_DROP_HOSTNAME: z.string().optional(),
		NEO_DROP_PUBLIC_CHUNK_BYTES: z.coerce
			.number()
			.int()
			.min(1024)
			.max(50 * 1024 * 1024)
			.optional(),
		NEO_DROP_ORIGIN_HTTP: z.enum(["1"]).optional(),
	})
	.parse(process.env);

/** How often neo is asked for the hostname when all is well, and while it has not answered (neo starting, or no hostname yet). */
const REFRESH_MS = 60_000;
const RETRY_MS = 3_000;

const target = listenTargetOf(env, process.pid, "NEO_DROP_PUBLIC_PORT");
const api = new SocketApi(env.NEO_DROP_API_SOCKET);
let hostname: string | null =
	env.NEO_DROP_HOSTNAME?.trim().toLowerCase() || null;

let timer: NodeJS.Timeout | undefined;
async function refresh(): Promise<void> {
	const config = await api.config();
	if (config) hostname = config.hostname?.trim().toLowerCase() || null;
	timer = setTimeout(
		() => void refresh(),
		config && hostname ? REFRESH_MS : RETRY_MS,
	);
}

const app = createPublicServer({
	api,
	hostname: () => hostname,
	chunkBytes: env.NEO_DROP_PUBLIC_CHUNK_BYTES,
	// Caddy is the only peer of the socket systemd passes; on the test port it is the loopback peer.
	trustForwardedFrom: target.kind === "fd" ? "unix" : "loopback",
	...(env.NEO_DROP_ORIGIN_HTTP
		? { originSchemes: ["http", "https"] as ("http" | "https")[] }
		: {}),
});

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

await refresh();
await listenOn(app, target);

import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import { memoryDirs } from "../location.js";
import { embedderFrom, indexThreads } from "./embed.js";
import { plainStore } from "./store-memory.js";
import { serveConnection } from "./transport.js";
import { createWorker } from "./worker.js";

// The index process (neo-memory.service): no network, one socket that systemd passes in, gone when idle. It prints codes and
// fixed sentences only, never a word of what it holds.

process.umask(0o077);

const say = (message: string, detail?: Record<string, unknown>) =>
	console.error(detail ? `${message} ${JSON.stringify(detail)}` : message);

for (const event of ["uncaughtException", "unhandledRejection"] as const)
	process.on(event, (error: unknown) => {
		const { name, code } = (error ?? {}) as { name?: string; code?: string };
		say(`memory index: ${event}`, { name, code });
		process.exit(1);
	});

// With PrivatePIDs= systemd 257 writes LISTEN_PID before it makes the namespace, so it names the number the process had
// outside: as the first process of its own namespace it takes the socket that LISTEN_FDS names.
if (
	process.env.LISTEN_FDS !== "1" ||
	(process.pid !== 1 && Number(process.env.LISTEN_PID) !== process.pid)
) {
	say("memory index: no socket was passed in");
	process.exit(1);
}

const dirs = memoryDirs(process.env.NEO_MEMORY_DIR ?? "/var/lib/neo/memory");

// for the real-host test: ten minutes is too long to wait there
const idleMs = Number(process.env.NEO_MEMORY_IDLE_MS);

const server = createServer();
/** Stops taking connections first: what comes now waits for the next process, which systemd starts. */
async function leave() {
	server.close();
	await worker.close();
	process.exit(0);
}

const worker = createWorker({
	dir: dirs.index,
	// until the database is chosen
	store: plainStore,
	embedder: embedderFrom(dirs.model, indexThreads(availableParallelism())),
	clock: Date.now,
	idleMs: idleMs > 0 ? idleMs : undefined,
	onIdle: () => void leave(),
	log: say,
});

server.on("connection", (socket) =>
	serveConnection(socket, worker.handle, (sent) => {
		server.close();
		void sent.finally(() => process.exit(0));
	}),
);
// a clean stop is no crash: nothing stays noted as being embedded
process.on("SIGTERM", () => void leave());
server.listen({ fd: 3 });

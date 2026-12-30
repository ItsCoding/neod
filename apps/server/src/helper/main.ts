import { chmodSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { endProcess } from "./held-up.js";
import { FIXED, LIMITS } from "./limits.js";
import { createOps, defaultOpsDeps, realHost } from "./ops.js";
import { createHelperServer } from "./protocol.js";

/**
 * neo-helper (4.1m): started by systemd socket activation (`neo-helper.socket`), runs as root with one capability, and
 * answers a fixed list of read operations (see HELPER_OPS in @neo/shared). It exits after 60 s without a connection;
 * the next connection starts it again, so it holds no state.
 *
 * Access control is the socket itself: `/run/neo-helper/helper.sock` is root:neo 0660 in a root:neo 0750 directory.
 * Node has no SO_PEERCRED, so there is no per-connection identity check; whoever can open the socket may ask the
 * operations below and nothing else.
 */

const version = (): string => {
	try {
		return readFileSync(FIXED.version, "utf8").trim().slice(0, 64) || "unknown";
	} catch {
		return "unknown";
	}
};

// One line per request on stdout, which systemd sends to the journal.
const audit = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const atStart: (() => Promise<void>)[] = [];
const helper = createHelperServer({
	handlers: createOps({ ...defaultOpsDeps(version), ...realHost() }, atStart),
	audit,
});

// Socket activation hands over exactly one descriptor (fd 3) and sets LISTEN_PID to this process. A path in
// NEO_HELPER_SOCKET is for development and tests only: the unit never sets it.
const activated =
	process.env.LISTEN_FDS === "1" &&
	process.env.LISTEN_PID === String(process.pid);
const devSocket = process.env.NEO_HELPER_SOCKET;
if (activated) {
	for (const work of atStart) void work().catch(() => {});
	helper.server.listen({ fd: 3 });
} else if (devSocket) {
	if (existsSync(devSocket)) unlinkSync(devSocket);
	helper.server.listen(devSocket, () => chmodSync(devSocket, 0o660));
} else {
	console.error(
		"neo-helper must be started by neo-helper.socket (LISTEN_FDS=1)",
	);
	process.exit(1);
}

const idle = setInterval(() => {
	if (
		helper.active() === 0 &&
		Date.now() - helper.lastActivity() >= LIMITS.idleExitMs
	) {
		helper.server.close(() => endProcess());
		// A connection that slipped in is not dropped: close() waits for it, and the timer below ends the wait.
		setTimeout(() => endProcess(), 5000).unref();
	}
}, 5000);
idle.unref();
helper.server.on("close", () => clearInterval(idle));
// listen() keeps the process alive; the idle timer is unref'd so it cannot do so by itself.
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => helper.server.close(() => endProcess()));

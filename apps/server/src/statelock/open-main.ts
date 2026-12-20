import { spawn } from "node:child_process";
import { appendFile, stat } from "node:fs/promises";
import { readStateLockConfig, UNLOCK_ATTEMPTS_FILE } from "./config.js";
import {
	createOpenServer,
	OPEN_IDLE_EXIT_MS,
	type OpenDeps,
	type Run,
} from "./open.js";

/**
 * neo-unlock-open: started by systemd socket activation (`neo-unlock-open.socket`), runs as root, answers `open` requests and
 * exits after 60 s without a connection. See open.ts for the protocol and the secret rules.
 */

/** The attempts file is a log in tmpfs; past this size lines are dropped rather than filling memory. */
const ATTEMPTS_MAX_BYTES = 1024 * 1024;
const RUN_TIMEOUT_MS = 120_000;

const run: Run = (cmd, args, opts) =>
	new Promise((resolve, reject) => {
		// A fixed environment: nothing of ours (and nothing that could carry the secret) reaches the child. stdout and stderr
		// are discarded: cryptsetup's messages are not shown to the caller.
		const child = spawn(cmd, [...args], {
			stdio: ["pipe", "ignore", "ignore"],
			env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
		});
		const kill = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
		child.on("error", (e) => {
			clearTimeout(kill);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(kill);
			resolve({ code: code ?? 1 });
		});
		child.stdin.on("error", () => {
			// The child ended before reading its stdin: its exit code tells the story.
		});
		child.stdin.end(opts?.stdin ?? "");
	});

const deps: OpenDeps = {
	readConfig: () => readStateLockConfig(),
	run,
	exists: async (path) => {
		try {
			await stat(path);
			return true;
		} catch {
			return false;
		}
	},
	appendAttempt: async (line) => {
		try {
			if ((await stat(UNLOCK_ATTEMPTS_FILE)).size > ATTEMPTS_MAX_BYTES) return;
		} catch {
			// no file yet
		}
		// The unit's UMask (0027) and Group=neo-unlock make the file root:neo-unlock 0640.
		await appendFile(UNLOCK_ATTEMPTS_FILE, `${line}\n`, { mode: 0o640 });
	},
	now: () => new Date(),
	audit: (line) => process.stdout.write(`${line}\n`),
};

const open = createOpenServer(deps);

// Socket activation hands over exactly one descriptor (fd 3) and sets LISTEN_PID to this process; there is no other way in.
const activated =
	process.env.LISTEN_FDS === "1" &&
	process.env.LISTEN_PID === String(process.pid);
if (activated) {
	open.server.listen({ fd: 3 });
} else {
	console.error(
		"neo-unlock-open must be started by neo-unlock-open.socket (LISTEN_FDS=1)",
	);
	process.exit(1);
}

const idle = setInterval(() => {
	if (
		open.active() === 0 &&
		Date.now() - open.lastActivity() >= OPEN_IDLE_EXIT_MS
	) {
		open.server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 5000).unref();
	}
}, 5000);
idle.unref();
open.server.on("close", () => clearInterval(idle));
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => open.server.close(() => process.exit(0)));

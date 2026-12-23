import { execFile, spawn } from "node:child_process";
import { existsSync, readlinkSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { PB_CONF, PB_MAPPER_DEVICE } from "../preboot/paths.js";
import { type CliDeps, runCli, secretPrompts } from "./cli.js";
import {
	bindsAreUp,
	STATE_MAPPER_DEVICE,
	UNLOCK_BINDS_FAILED_FILE,
} from "./config.js";
import { realConversionCheckDeps } from "./conversion-check.js";
import { realConversionExemptDeps } from "./conversion-exempt.js";
import { sendOpenRequest } from "./open-client.js";
import { realRecoveryDeps } from "./recovery-host.js";

/** Entry of `neo-unlock` (install/bin/neo-unlock runs it with Node). The logic and its tests are in cli.ts. */

function readStdin(): Promise<string> {
	return new Promise((resolve, reject) => {
		const parts: Buffer[] = [];
		process.stdin.on("data", (d: Buffer) => parts.push(d));
		process.stdin.on("end", () =>
			resolve(Buffer.concat(parts).toString("utf8")),
		);
		process.stdin.on("error", reject);
	});
}

const unitState = (unit: string): Promise<string> =>
	new Promise((resolve) => {
		execFile("/usr/bin/systemctl", ["is-active", unit], (_err, stdout) =>
			resolve(String(stdout).trim() || "unknown"),
		);
	});

const ttyName = (): string | null => {
	try {
		return readlinkSync("/proc/self/fd/0");
	} catch {
		return null;
	}
};

/** One visible line from the terminal (the typed RESTORE). The prompt goes to stderr, like the password prompts. */
const readLine = async (prompt: string): Promise<string> => {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return await rl.question(prompt);
	} finally {
		rl.close();
	}
};

// A preboot host (docs/encrypted-state.md): the volume was opened before this system booted; the same commands work on its device.
const preboot = existsSync(PB_CONF);
const NEO_PREBOOT = "/usr/local/sbin/neo-preboot";

const prompts = secretPrompts(process.stdin, (t) => process.stderr.write(t));

const deps: CliDeps = {
	isRoot: () => process.getuid?.() === 0,
	stdinIsTty: process.stdin.isTTY === true,
	readSecretTty: prompts.read,
	echoOn: prompts.done,
	readStdin,
	send: (req) => sendOpenRequest(req),
	env: process.env,
	ttyName: ttyName(),
	out: (line) => process.stdout.write(`${line}\n`),
	err: (line) => process.stderr.write(`${line}\n`),
	// /srv/neo-state and every target of binds.list are mount points (binds.sh up made them): the state is usable, not only unlocked
	// (a preboot host has no binds: its root is the volume, so nothing is asked)
	...(preboot
		? {}
		: {
				stateBound: async () => {
					try {
						const [mountinfo, list] = await Promise.all([
							readFile("/proc/self/mountinfo", "utf8"),
							readFile("/usr/local/lib/neo/state-lock/binds.list", "utf8"),
						]);
						return bindsAreUp(mountinfo, list);
					} catch {
						return false;
					}
				},
			}),
	deviceOpen: async () => {
		try {
			statSync(preboot ? PB_MAPPER_DEVICE : STATE_MAPPER_DEVICE);
			return true;
		} catch {
			return false;
		}
	},
	unitState,
	startFailure: async () => {
		try {
			return (await readFile(UNLOCK_BINDS_FAILED_FILE, "utf8")).slice(0, 4096);
		} catch {
			return null;
		}
	},
	sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
	now: Date.now,
	conversionCheck: realConversionCheckDeps({
		dbPath: process.env.NEO_DB ?? "/var/lib/neo/neo.db",
		keyPath: process.env.NEO_SECRET_KEY ?? "/var/lib/neo/secret.key",
	}),
	conversionExempt: realConversionExemptDeps({
		dbPath: process.env.NEO_DB ?? "/var/lib/neo/neo.db",
	}),
	preboot: {
		present: async () => preboot,
		status: () =>
			new Promise<number>((resolve) => {
				const child = spawn(NEO_PREBOOT, ["status"], { stdio: "inherit" });
				child.on("error", () => {
					process.stderr.write(`${NEO_PREBOOT} could not be started\n`);
					resolve(3);
				});
				child.on("exit", (code) => resolve(code ?? 3));
			}),
	},
	recovery: realRecoveryDeps({
		preboot,
		dbPath: process.env.NEO_DB ?? "/var/lib/neo/neo.db",
		keyPath: process.env.NEO_SECRET_KEY ?? "/var/lib/neo/secret.key",
		readLine,
	}),
};

process.exitCode = await runCli(process.argv.slice(2), deps);

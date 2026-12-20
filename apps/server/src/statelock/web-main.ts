import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { get } from "node:http";
import { networkInterfaces } from "node:os";
import {
	bindsAreUp,
	STATE_MAPPER_DEVICE,
	UNLOCK_BINDS_FAILED_FILE,
	UNLOCK_CHECKING_FILE,
} from "./config.js";
import { sendOpenRequest } from "./open-client.js";
import {
	createListeners,
	createLockApp,
	readTlsFiles,
	resolveListenAddresses,
} from "./web.js";

/**
 * neo-unlock-web: the lock page. Runs as a DynamicUser with the group neo-unlock (see install/units/neo-unlock-web.service).
 * It ends 3 s after neo's panel answers, so that Caddy can bind port 443 on the same addresses.
 */

const PORT = 443;
/** binds.sh and binds.list, installed by stage 58. */
const STATE_LOCK_LIB = "/usr/local/lib/neo/state-lock";
// stage 58 writes the panel's own health URL into a drop-in of the unit (neo.env is in the volume and not readable here).
const HEALTH_URL =
	process.env.NEO_UNLOCK_HEALTH_URL ?? "http://127.0.0.1:8080/healthz";

const log = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const deviceOpen = async (): Promise<boolean> => {
	try {
		await stat(STATE_MAPPER_DEVICE);
		return true;
	} catch {
		return false;
	}
};

/** neo's own /healthz answers {"ok":true} on its loopback listener. Never used for anything but the answer's yes or no. */
const panelHealthy = (): Promise<boolean> =>
	new Promise((resolve) => {
		const url = new URL(HEALTH_URL);
		if (url.protocol !== "http:") return resolve(false);
		const req = get(
			{ host: url.hostname, port: url.port, path: url.pathname, timeout: 2000 },
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (d: string) => {
					if (body.length < 1024) body += d;
				});
				res.on("end", () => {
					try {
						resolve(res.statusCode === 200 && JSON.parse(body).ok === true);
					} catch {
						resolve(false);
					}
				});
			},
		);
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve(false));
	});

// binds.sh up leaves /srv/neo-state and every target of binds.list as mount points; the unit's mount namespace is a slave of the
// host's, so the mounts made after it started show up in /proc/self/mountinfo.
const bindsUp = async (): Promise<boolean> => {
	try {
		const [mountinfo, list] = await Promise.all([
			readFile("/proc/self/mountinfo", "utf8"),
			readFile(`${STATE_LOCK_LIB}/binds.list`, "utf8"),
		]);
		return bindsAreUp(mountinfo, list);
	} catch {
		return false;
	}
};

// binds.sh writes why it stopped (a source of the volume is gone) to a file in /run/neo-unlock (group neo-unlock, 0640).
const startFailure = async (): Promise<string | null> => {
	try {
		return (await readFile(UNLOCK_BINDS_FAILED_FILE, "utf8")).slice(0, 4096);
	} catch {
		return null;
	}
};

// binds.sh mount writes `checking <epoch>` here while e2fsck runs: a long check is not a failure (review m9).
const checkingNote = async (): Promise<string | null> => {
	try {
		return (await readFile(UNLOCK_CHECKING_FILE, "utf8")).slice(0, 64);
	} catch {
		return null;
	}
};

const { app } = createLockApp({
	forward: (req) => sendOpenRequest(req),
	deviceOpen,
	panelHealthy,
	bindsUp,
	startFailure,
	checkingNote,
	log,
	onReady: () => process.exit(0),
});

const readRoute = (): string => {
	try {
		return readFileSync("/proc/net/route", "utf8");
	} catch {
		return "";
	}
};

await app.ready();
const listeners = createListeners({
	addresses: () => resolveListenAddresses(networkInterfaces(), readRoute()),
	// systemd's LoadCredential puts the two files here; the path in /etc/neo is for a run outside the unit.
	tls: () => readTlsFiles(process.env.CREDENTIALS_DIRECTORY),
	handler: app.routing as never,
	port: PORT,
	log,
});

// Addresses and certificates can appear after boot (tailscale0, the daily copy): look again every 5 s.
const loop = setInterval(() => {
	listeners
		.tick()
		.catch((e: unknown) =>
			log(
				`listener check failed: ${e instanceof Error ? e.message : String(e)}`,
			),
		);
}, 5000);
listeners
	.tick()
	.catch((e: unknown) =>
		log(`listener check failed: ${e instanceof Error ? e.message : String(e)}`),
	);
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => {
		clearInterval(loop);
		listeners.close().then(() => process.exit(0));
	});

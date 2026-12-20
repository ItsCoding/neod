import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readApproveResult, readSelfCheck } from "./approve.js";
import { findPowerButtons } from "./button.js";
import { openDevice, startPower } from "./service.js";

/**
 * neo-power (spec 4): a root service that reads the NUC's power button (an input device) and acts on it.
 *   - one press (no second one within 2 s): `neo device approve --button`, which approves the sign-in that is waiting for the
 *     button (it writes a row in the database; the server polls it). Exit 0 = approved, 3 (`EXIT.nothing`) = nothing was waiting: both are
 *     normal. It runs when the 2 s window ends, so a double press never approves anything.
 *   - two presses within 2 s: a clean `systemctl poweroff`. (Not a hold: the ACPI button driver reports key down and up
 *     together, so how long the button is held cannot be seen.)
 * The logind drop-in neo-power.conf makes logind ignore the key, so these are the only things the button does while this
 * service runs. It is not neo-helper's job: the helper is socket-activated, leaves after 60 s and has no access to /dev.
 *
 * No power button (a VM, a host without one): one log line and exit 0; the unit does not restart on a clean exit.
 * Everything goes to stdout, which systemd sends to the journal.
 */

const NEO_CLI = "/usr/local/bin/neo";
const SYSTEMCTL = "/usr/bin/systemctl";

const log = (line: string): void => {
	process.stdout.write(`neo-power: ${line}\n`);
};

let devices: string;
try {
	devices = readFileSync("/proc/bus/input/devices", "utf8");
} catch (error) {
	log(`cannot read /proc/bus/input/devices: ${String(error)}`);
	process.exit(1);
}
// A NUC lists two "Power Button" devices and the firmware decides which one the button fires: both are read, as one button.
const found = findPowerButtons(devices);
if (found.length === 0) {
	log("no power button");
	process.exit(0);
}
log(`reading the power button at ${found.join(", ")}`);

/** The neo CLI runs install/bin/neo, which as root re-runs itself as user neo. No shell: fixed argv. */
const approve = (): void => {
	execFile(
		NEO_CLI,
		["device", "approve", "--button"],
		{ timeout: 30_000 },
		(error, stdout, stderr) =>
			log(readApproveResult(error, `${stdout}${stderr}`).line),
	);
};

// Once at start: the CLI must run under this unit's sandbox (runuser, the database, the migrations). A failure is logged loudly, not
// swallowed as "no sign-in was waiting" at the first press; the double press does not need the CLI, so the service goes on.
execFile(
	NEO_CLI,
	["device", "list"],
	{ timeout: 30_000 },
	(error, stdout, stderr) =>
		log(readSelfCheck(error, `${stdout}${stderr}`.slice(-300)).line),
);

const poweroff = (): void => {
	log("power.shutdown: double press, powering off");
	execFile(SYSTEMCTL, ["poweroff"], { timeout: 30_000 }, (error) => {
		if (error !== null) log(`systemctl poweroff failed: ${String(error)}`);
	});
};

const power = startPower({
	paths: found,
	open: (path) => openDevice(path),
	now: () => Date.now(),
	setTimer: (ms, fn) => {
		const timer = setTimeout(fn, ms);
		return () => clearTimeout(timer);
	},
	onShort: approve,
	onDouble: poweroff,
});

// SIGTERM (systemctl stop, restart, shutdown) and SIGINT: close the devices, drop an open press window (no approval and no poweroff
// on the way out) and exit 0 at once. The devices are read by child processes (service.ts says why), so nothing blocks the exit; the
// timer is only a safety net, well under the unit's TimeoutStopSec.
let stopping = false;
const stop = (signal: string): void => {
	if (stopping) return;
	stopping = true;
	log(`${signal}: stopping`);
	setTimeout(() => process.exit(0), 3000).unref();
	power.stop();
};
for (const signal of ["SIGTERM", "SIGINT"] as const)
	process.on(signal, () => stop(signal));

power.finished.then(
	() => process.exit(0),
	(error: unknown) => {
		// One turn later: on a stop, a reader's end can be seen just before the signal handler runs, and that is the stop.
		setTimeout(() => {
			if (stopping) process.exit(0);
			log(`reading ${found.join(", ")} failed: ${String(error)}`);
			process.exit(1);
		}, 100);
	},
);

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
	type Drive,
	type DriveBus,
	DriveDevicePath,
	type DriveReading,
	NeoError,
} from "@neo/shared";
import {
	emptyReading,
	readSmart,
	SMART_EXIT_ASLEEP,
	SMART_EXIT_NOT_OPENED,
} from "../disk/health/smart-json.js";
import { type DrivesDeps, defaultDrivesDeps, readDrives } from "./drives.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { OpsModule } from "./ops.js";

/**
 * `drive.health` (Disk > Drives, drive health): asks one drive how it is, with `smartctl`. Read only, in this order and on nothing
 * else:
 *
 *  1. The one argument is a drive id of `disk.drives`. Path, device type, options and "wake it" never come from the caller.
 *  2. The drive is looked up by that id in a fresh read of the host (the same read `disk.drives` answers from); its path must be a
 *     plain `/dev/<name>`. A virtual disk, an SD card and a loop device are answered without running anything.
 *  3. `smartctl` runs with a fixed argv per bus (`smartArgs`; never `-s`, `-t`, `-X`, `-o`, `-S`), in one transient unit outside
 *     this helper's sandbox (which has no device nodes) that may open that one device and nothing else, has two capabilities, no
 *     network and a read-only system. A hard disk in standby is not woken (`--nocheck=standby,3`).
 *  4. The answer is reduced to `DriveReading` (smart-json.ts): numbers of a fixed list of fields. No text of smartctl or of the
 *     drive, no serial number.
 *
 * One run per drive at a time (`CONFLICT` for the second). One run has 25 s, all of one call 55 s.
 */

export const SMARTCTL = "/usr/sbin/smartctl";

export const SMART_LIMITS = {
	outputBytes: 1024 * 1024,
	runSeconds: 25,
	/** Beyond `RuntimeMaxSec`, what systemd-run itself is given before it is killed. */
	graceMs: 5000,
	/** All runs of one call; the operation itself has 60 s. */
	totalMs: 55_000,
	/** A second run is not started with less than this. */
	minRunSeconds: 5,
} as const;

/** The argv of smartctl for a drive of a bus. `asSat` is the second try of a USB drive. */
export function smartArgs(
	bus: DriveBus,
	path: string,
	asSat = false,
): string[] {
	// --nocheck is for ATA and SCSI only
	if (bus === "nvme") return ["--json=c", "-d", "nvme", "-a", path];
	const sleeping = `--nocheck=standby,${SMART_EXIT_ASLEEP}`;
	// -d for SATA: finding out the type may spin a disk up
	if (bus === "sata")
		return ["--json=c", "-d", "sat", sleeping, "-a", "-l", "devstat", path];
	// without -d, smartctl looks a USB adapter up in its own table and sends nothing to one it does not know
	return ["--json=c", ...(asSat ? ["-d", "sat"] : []), sleeping, "-a", path];
}

/** The properties of the unit smartctl runs in: that device, two capabilities, nothing else to write or reach. */
export function smartUnitProperties(path: string, seconds: number): string[] {
	return [
		"NoNewPrivileges=yes",
		"PrivateNetwork=yes",
		"PrivateTmp=yes",
		"ProtectHome=yes",
		"ProtectSystem=strict",
		"DevicePolicy=closed",
		`DeviceAllow=${path} rw`,
		"CapabilityBoundingSet=CAP_SYS_RAWIO CAP_SYS_ADMIN",
		`RuntimeMaxSec=${seconds}`,
	];
}

export interface SmartDeps {
	/** The reading of the host, as `disk.drives` makes it. */
	drives: DrivesDeps;
	/** Starts systemd-run, the only program this module starts. */
	run: RunChild;
	systemdRun: string;
	smartctl: string;
	/** Whether `smartctl` is installed. */
	exists: (path: string) => Promise<boolean>;
	now: () => number;
	/** For how long a run took. */
	monotonic: () => number;
}

export const defaultSmartDeps = (
	drives: DrivesDeps = defaultDrivesDeps(),
): SmartDeps => ({
	drives,
	run: runChild,
	systemdRun: FIXED.systemdRun,
	smartctl: SMARTCTL,
	exists: async (path) => {
		try {
			await access(path, constants.X_OK);
			return true;
		} catch {
			return false;
		}
	},
	now: Date.now,
	monotonic: () => performance.now(),
});

interface Run {
	reading: DriveReading;
	code: number | null;
}

const gone = () =>
	new NeoError(
		"NOT_FOUND",
		"That drive is not there any more. Look at the list again.",
	);

export function createSmartModule(deps: SmartDeps): OpsModule {
	const busy = new Set<string>();
	let seq = 0;
	const epoch = Date.now().toString(36);

	/** One run of smartctl, at most `seconds` long. */
	async function run(
		driveId: string,
		path: string,
		args: string[],
		seconds: number,
	): Promise<Run> {
		seq += 1;
		const hash = createHash("sha256")
			.update(driveId)
			.digest("hex")
			.slice(0, 10);
		const started = deps.monotonic();
		const late = () => deps.monotonic() - started >= seconds * 1000 - 500;
		let out: { code: number | null; stdout: string };
		try {
			out = await deps.run({
				file: deps.systemdRun,
				args: [
					"--no-ask-password",
					"--quiet",
					// waits for the unit and passes its exit status on, which is a bit field of smartctl
					"--wait",
					"--pipe",
					"--collect",
					`--unit=neo-smart-${hash}-${epoch}-${seq}`,
					"--description=neod drive health",
					...smartUnitProperties(path, seconds).map((p) => `--property=${p}`),
					"--",
					deps.smartctl,
					...args,
				],
				timeoutMs: seconds * 1000 + SMART_LIMITS.graceMs,
				maxOutputBytes: SMART_LIMITS.outputBytes,
				label: "smartctl",
			});
		} catch {
			return {
				reading: emptyReading(
					deps.now(),
					"failed",
					late() ? "timeout" : "error",
				),
				code: null,
			};
		}
		let reading = readSmart(out.stdout, out.code, deps.now());
		// a unit that systemd ended has left no whole answer
		if (reading.state === "failed" && late())
			reading = emptyReading(deps.now(), "failed", "timeout");
		return { reading, code: out.code };
	}

	async function read(driveId: string): Promise<DriveReading> {
		const started = deps.monotonic();
		const { list } = await readDrives(deps.drives);
		const drive = list.drives.find((d) => d.id === driveId);
		if (!drive) throw gone();
		if (!DriveDevicePath.safeParse(drive.path).success)
			throw new NeoError("INVALID", "That drive cannot be read");
		if (
			drive.bus === "virtio" ||
			drive.bus === "mmc" ||
			/^\/dev\/loop\d/.test(drive.path)
		)
			return emptyReading(deps.now(), "unsupported", "virtual");
		if (!(await deps.exists(deps.smartctl)))
			return emptyReading(deps.now(), "no-tool");

		const reading = await ask(drive, started);
		// another drive may have taken the name between the lookup and smartctl: its figures are not this drive's
		const after = (await readDrives(deps.drives)).list.drives;
		if (after.find((d) => d.id === driveId)?.path !== drive.path) throw gone();
		return reading;
	}

	/** Runs smartctl on a drive that was looked up. */
	async function ask(drive: Drive, started: number): Promise<DriveReading> {
		const driveId = drive.id;
		/** The seconds a run may take now. */
		const left = () =>
			Math.min(
				SMART_LIMITS.runSeconds,
				Math.floor(
					(SMART_LIMITS.totalMs -
						SMART_LIMITS.graceMs -
						(deps.monotonic() - started)) /
						1000,
				),
			);
		const first = await run(
			driveId,
			drive.path,
			smartArgs(drive.bus, drive.path),
			Math.max(SMART_LIMITS.minRunSeconds, left()),
		);
		// exit 3 means asleep only where --nocheck was given
		if (drive.bus === "nvme" && first.reading.state === "asleep")
			return emptyReading(deps.now(), "failed", "error");
		if (drive.bus !== "usb") return first.reading;

		// an adapter smartctl does not know, or could not open: once more as a SATA drive behind a translating adapter
		const { reading, code } = first;
		const notOpened =
			reading.reason === "usb-adapter" ||
			(reading.state === "failed" &&
				reading.reason !== "timeout" &&
				code !== null &&
				(code & SMART_EXIT_NOT_OPENED) !== 0);
		if (!notOpened) return reading;
		const seconds = left();
		if (seconds < SMART_LIMITS.minRunSeconds)
			return emptyReading(deps.now(), "failed", "timeout");
		const second = await run(
			driveId,
			drive.path,
			smartArgs(drive.bus, drive.path, true),
			seconds,
		);
		if (second.reading.state === "failed" && second.reading.reason === "error")
			return emptyReading(deps.now(), "unsupported", "usb-adapter");
		return second.reading;
	}

	return {
		unitNames: [],
		ops: {
			async "drive.health"({ driveId }) {
				if (busy.has(driveId))
					throw new NeoError("CONFLICT", "That drive is being read already");
				busy.add(driveId);
				try {
					return await read(driveId);
				} finally {
					busy.delete(driveId);
				}
			},
		},
	};
}

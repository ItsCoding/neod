import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import {
	CLOUD_INIT_TEXT,
	hostNameProblem,
	isKnownZone,
	NeoError,
	plainLine,
	TIME_ZONE_PATTERN,
} from "@neo/shared";
import { APT_UNIT_FILES } from "./apt.js";
import { didNotFinish } from "./child.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * `host.timezone.set`, `host.ntp.set` and `host.name.set` (Settings > Date, time & name). Fixed programs with fixed argvs,
 * never a shell.
 *
 * The zone is checked here again: its shape, then that it is one whole line of `timedatectl list-timezones`, so nothing
 * that is not a zone of this host reaches `set-timezone`, and that times can be computed in it.
 *
 * The name is checked here again too, and the whole rename is the root's own script (install/host/set-name.sh), which this
 * service may not do itself: it cannot write /etc. It runs in a unit of its own and is safe to run again after any stop.
 *
 * neod takes a new zone or name with a restart, which the server asks for on its own (`host.neod.restart`) once it has
 * looked again that nothing would be cut off; a timer asks systemd two seconds later, so that the answer gets out first.
 *
 * All three are refused while an update or a restore of neod or an apt run is under way, and when systemd does not say
 * whether one is.
 */

const RUN_TIMEOUT_MS = 30_000;
const RENAME_TIMEOUT_MS = 45_000;
/** The script's own statuses for what it refuses before it touches anything. */
const REFUSALS: Readonly<Record<number, string>> = {
	4: "An earlier rename is still running on the server. Wait a moment and try again.",
	5: `${CLOUD_INIT_TEXT} Nothing was changed.`,
};

/** The units a restart of neod, or a change under its feet, must not meet. */
const BUSY_UNITS = [
	"neo-update.service",
	"neo-self-restore.service",
	...Object.values(APT_UNIT_FILES),
];

/**
 * Refuses (CONFLICT) while an update, a restore or a package run is running on the host: what would restart neod or meet the
 * package locks must not start beside them.
 */
export async function refuseWhileHostBusy(run: RunChild): Promise<void> {
	const out = await run({
		file: FIXED.systemctl,
		args: [
			"--no-pager",
			"--no-ask-password",
			"show",
			"-p",
			"Id",
			"-p",
			"LoadState",
			"-p",
			"ActiveState",
			"-p",
			"SubState",
			"--",
			...BUSY_UNITS,
		],
		timeoutMs: RUN_TIMEOUT_MS,
		maxOutputBytes: 64 * 1024,
		stderrBytes: 2048,
		label: "systemctl",
	});
	if (out.code !== 0)
		throw new NeoError("UNAVAILABLE", "systemd did not answer");
	for (const block of out.stdout.split(/\n\s*\n/)) {
		const fields = new Map<string, string>();
		for (const line of block.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
		}
		if (fields.get("LoadState") !== "loaded") continue;
		const active = fields.get("ActiveState");
		if (
			active === "activating" ||
			active === "deactivating" ||
			active === "reloading" ||
			(active === "active" && fields.get("SubState") === "running")
		)
			throw new NeoError(
				"CONFLICT",
				"An update or a restore is running on the host; wait until it is done",
			);
	}
}

export interface HostSettingsDeps {
	run?: RunChild;
	/** Six hex characters for the name of the transient unit. */
	newId?: () => string;
	/** Whether the rename script is there (stage 67 installs it). */
	isFile?: (path: string) => Promise<boolean>;
}

export function createHostSettingsModule(
	deps: HostSettingsDeps = {},
): OpsModule {
	const run = deps.run ?? runChild;
	const newId = deps.newId ?? (() => randomBytes(3).toString("hex"));
	const isFile =
		deps.isFile ??
		((path: string) =>
			stat(path).then(
				(found) => found.isFile(),
				() => false,
			));
	// One change at a time.
	let queue: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = queue.then(fn, fn);
		queue = next.catch(() => {});
		return next;
	};

	const exec = (
		file: string,
		args: string[],
		label: string,
		timeoutMs = RUN_TIMEOUT_MS,
	) =>
		run({
			file,
			args,
			timeoutMs,
			maxOutputBytes: 64 * 1024,
			stderrBytes: 2048,
			label,
		});

	const timedatectl = (args: string[]) =>
		exec(FIXED.timedatectl, ["--no-ask-password", ...args], "timedatectl");

	const failed = (what: string, stderr: string | undefined): NeoError => {
		const why = plainLine((stderr ?? "").trim().split("\n")[0] ?? "");
		return new NeoError("UNAVAILABLE", why ? `${what}: ${why}` : what);
	};

	async function restartNeod(): Promise<{ ok: true }> {
		await refuseWhileHostBusy(run);
		let out: Awaited<ReturnType<typeof exec>>;
		try {
			out = await exec(
				FIXED.systemdRun,
				[
					"--no-ask-password",
					"--quiet",
					"--collect",
					"--on-active=2s",
					"--timer-property=AccuracySec=100ms",
					`--unit=neod-restart-${newId()}`,
					"--",
					FIXED.systemctl,
					"try-restart",
					"neo.service",
				],
				"systemd-run",
			);
		} catch (error) {
			// Killed at its limit: systemd may have the request already, and "failed" must mean that no restart follows.
			if (
				error instanceof NeoError &&
				error.message === didNotFinish("systemd-run")
			)
				return { ok: true };
			throw error;
		}
		if (out.code !== 0)
			throw failed("systemd did not take the restart of neod", out.stderr);
		return { ok: true };
	}

	async function setZone(zone: string): Promise<{ ok: true }> {
		if (!TIME_ZONE_PATTERN.test(zone) || zone.length > 64)
			throw new NeoError("INVALID", "This is not a time zone name");
		await refuseWhileHostBusy(run);
		const list = await timedatectl(["list-timezones"]);
		if (list.code !== 0)
			throw failed("The host did not list its time zones", list.stderr);
		if (!list.stdout.split("\n").includes(zone))
			throw new NeoError("INVALID", "That time zone is not in the host's list");
		// the host may list a zone that times cannot be computed in: neod's schedules would stop on it
		if (!isKnownZone(zone))
			throw new NeoError("INVALID", "neod cannot compute times in that zone");
		const out = await timedatectl(["set-timezone", "--", zone]);
		if (out.code !== 0)
			throw failed("The host did not take the time zone", out.stderr);
		return { ok: true };
	}

	async function setName(name: string): Promise<{ ok: true }> {
		if (hostNameProblem(name) !== null)
			throw new NeoError("INVALID", "This is not a host name");
		await refuseWhileHostBusy(run);
		if (!(await isFile(FIXED.setName)))
			throw new NeoError(
				"UNAVAILABLE",
				"This host cannot be renamed yet. Run the installer of this release once.",
			);
		const out = await exec(
			FIXED.systemdRun,
			[
				"--no-ask-password",
				"--quiet",
				"--wait",
				"--collect",
				"--pipe",
				`--unit=neod-rename-${newId()}`,
				"--",
				FIXED.setName,
				name,
			],
			"set-name",
			RENAME_TIMEOUT_MS,
		);
		const refused = out.code === null ? undefined : REFUSALS[out.code];
		if (refused) throw new NeoError("CONFLICT", refused);
		if (out.code !== 0) {
			const last = (out.stderr ?? "").trim().split("\n").at(-1) ?? "";
			const why = plainLine(last.replace(/^set-name: /, ""));
			throw new NeoError(
				"UNAVAILABLE",
				`The server was not renamed all the way${why ? `: ${why}` : ""}. Rename it again to finish.`,
			);
		}
		return { ok: true };
	}

	async function setNtp(enabled: boolean): Promise<{ ok: true }> {
		const out = await timedatectl(["set-ntp", enabled ? "true" : "false"]);
		if (out.code !== 0)
			throw failed("The host did not change automatic time", out.stderr);
		return { ok: true };
	}

	return {
		unitNames: [],
		ops: {
			// changes nothing: an answer means this helper knows the operations of the page
			async "host.settings.check"() {
				return { ok: true as const };
			},
			"host.timezone.set": (args) => exclusive(() => setZone(args.zone)),
			"host.ntp.set": (args) => exclusive(() => setNtp(args.enabled)),
			"host.name.set": (args) => exclusive(() => setName(args.name)),
			"host.neod.restart": () => exclusive(() => restartNeod()),
		} satisfies Partial<Handlers>,
	};
}

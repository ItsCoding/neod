import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
	APT_CHECK_MAX_AGE_MS,
	APT_LOG_MAX_BYTES,
	AptStarted,
	type AptStatusResult,
	type AptUnit,
	type AptUnitView,
	AptUpgradeListArgs,
	NeoError,
} from "@neo/shared";
import { redact } from "../jobs/redact.js";
import { parseCheckLog } from "../updates/apt/parse.js";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

// Apt updates and the reboot (Settings > Updates). `apt-get` cannot run inside the helper's sandbox (no network, a read-only
// file system, no setuid), so the helper does not run it: it starts one of eight FIXED systemd units that the installer put
// in /etc/systemd/system (install/units/neo-apt-*.service, stage 69), reads their state with `systemctl show` and hands out
// the end of their log. The caller names a unit out of an enum; no command, argument, path or environment of the caller
// reaches the units. One run at a time: while any of the eight is running every start (and the reboot) is refused.
// The one value that does reach a unit is the package list of `apt.upgrade.list`: it is checked against the last check, written
// by the helper to a file of its own directory, and read again (and checked again) by the unit's fixed script.

/** The unit file of each name. Anchored and fixed: this table is the whole list of what the helper may start. */
export const APT_UNIT_FILES: Readonly<Record<AptUnit, string>> = {
	check: "neo-apt-check.service",
	upgrade: "neo-apt-upgrade.service",
	simulate: "neo-apt-simulate.service",
	"security-on": "neo-apt-security-on.service",
	"security-off": "neo-apt-security-off.service",
	"upgrade-list": "neo-apt-upgrade-list.service",
	needrestart: "neo-apt-needrestart.service",
	"restart-services": "neo-apt-restart-services.service",
};
/** The file the `upgrade-list` unit reads (install/apt/neo-apt-upgrade-list.sh), in the helper's log directory. */
export const UPGRADE_LIST_FILE = "upgrade-list.txt";
/** The log of the last check: the packages a list may name are the ones in it. */
const CHECK_LOG_FILE = "neo-apt-check.log";
/** A check log is a few hundred KB at most (2000 packages); a longer file is not read. */
const CHECK_LOG_MAX_BYTES = 8 * 1024 * 1024;
const UNITS = Object.keys(APT_UNIT_FILES) as AptUnit[];
/** The transient unit neo's self-update runs its installer in (helper/neo-update.ts). */
const NEO_UPDATE_UNIT = "neo-update.service";

export interface AptDeps {
	run?: RunChild;
	systemctl?: string;
	/** Where the units write their logs (root-owned, made by the installer). */
	logDir?: string;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** Starts closer together than this are refused (default `LIMITS.aptStartMinGapMs`). */
	startMinGapMs?: number;
	/** Reboots closer together than this are refused (default `LIMITS.rebootMinGapMs`). */
	rebootMinGapMs?: number;
	/** How long a start waits for systemd to show the new run (default 5 s). */
	settleMs?: number;
}

export const defaultAptDeps = (): AptDeps => ({
	logDir: FIXED.aptDir,
});

const SHOW_PROPERTIES = [
	"Id",
	"LoadState",
	"ActiveState",
	"SubState",
	"Result",
	"ExecMainStatus",
	"InvocationID",
	"InactiveExitTimestamp",
	"StateChangeTimestamp",
] as const;

const unixMs = (value: string | undefined): number | null => {
	const match = /^@(\d{1,13})(?:\.\d+)?$/.exec(value ?? "");
	const seconds = match ? Number(match[1]) : 0;
	return seconds > 0 ? seconds * 1000 : null;
};

const IDLE: AptUnitView = {
	state: "idle",
	invocation: null,
	startedAt: null,
	endedAt: null,
	exitStatus: null,
};

/** One `systemctl show` block as the view of a unit. Anything unreadable is `idle`: never an invented result. */
export function viewOf(block: Record<string, string>): AptUnitView {
	if (block.LoadState !== "loaded") return IDLE;
	const active = block.ActiveState;
	const sub = block.SubState;
	let state: AptUnitView["state"] = "idle";
	if (
		active === "activating" ||
		active === "deactivating" ||
		active === "reloading" ||
		(active === "active" && sub === "running")
	)
		state = "running";
	else if (active === "failed") state = "failed";
	else if (active === "active")
		state = block.Result === "success" ? "succeeded" : "failed";
	const status = /^-?\d{1,5}$/.test(block.ExecMainStatus ?? "")
		? Number(block.ExecMainStatus)
		: null;
	const invocation = /^[0-9a-f]{32}$/i.test(block.InvocationID ?? "")
		? (block.InvocationID as string)
		: null;
	return {
		state,
		invocation,
		startedAt: state === "idle" ? null : unixMs(block.InactiveExitTimestamp),
		endedAt:
			state === "succeeded" || state === "failed"
				? unixMs(block.StateChangeTimestamp)
				: null,
		exitStatus: state === "idle" || state === "running" ? null : status,
	};
}

/** `systemctl show` of several units: blocks separated by an empty line, each starting with `Id=`. */
export function parseShow(
	text: string,
): Record<string, Record<string, string>> {
	const out: Record<string, Record<string, string>> = {};
	for (const part of text.split(/\n\s*\n/)) {
		const block: Record<string, string> = {};
		for (const line of part.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) block[line.slice(0, at)] = line.slice(at + 1);
		}
		if (block.Id) out[block.Id] = block;
	}
	return out;
}

// Control characters other than tab and newline are taken out of a log (and the ESC of colour codes with them).
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** The end of a log as text for a monospace view: redacted, no control characters, cut at a line start. */
export function tailText(raw: Buffer, cut: boolean): string {
	let text = raw.toString("utf8");
	if (cut) {
		const nl = text.indexOf("\n");
		text = nl === -1 ? "" : text.slice(nl + 1);
	}
	return redact(text.replace(CONTROL, " "));
}

export function createAptModule(deps: AptDeps): OpsModule & {
	ops: Pick<
		Handlers,
		| "apt.check"
		| "apt.upgrade"
		| "apt.security.set"
		| "apt.upgrade.list"
		| "apt.needrestart.list"
		| "apt.needrestart.restart"
		| "apt.status"
		| "apt.log"
		| "system.reboot"
	>;
} {
	const run = deps.run ?? runChild;
	const systemctlBin = deps.systemctl ?? FIXED.systemctl;
	const logDir = deps.logDir ?? FIXED.aptDir;
	const now = deps.now ?? Date.now;
	const sleep =
		deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const startGap = deps.startMinGapMs ?? LIMITS.aptStartMinGapMs;
	const rebootGap = deps.rebootMinGapMs ?? LIMITS.rebootMinGapMs;
	const settleMs = deps.settleMs ?? 5000;

	const systemctl = (args: string[]) =>
		run({
			file: systemctlBin,
			args: ["--no-pager", "--no-ask-password", ...args],
			timeoutMs: LIMITS.systemctlTimeoutMs,
			maxOutputBytes: 64 * 1024,
			label: "systemctl",
		});

	async function statusAll(): Promise<AptStatusResult["units"]> {
		const out = await systemctl([
			"show",
			"--timestamp=unix",
			...SHOW_PROPERTIES.flatMap((p) => ["-p", p]),
			"--",
			...UNITS.map((u) => APT_UNIT_FILES[u]),
		]);
		if (out.code !== 0)
			throw new NeoError("UNAVAILABLE", "systemd did not answer");
		const blocks = parseShow(out.stdout);
		const units = {} as AptStatusResult["units"];
		for (const unit of UNITS)
			units[unit] = viewOf(blocks[APT_UNIT_FILES[unit]] ?? {});
		return units;
	}

	/** One start or reboot at a time inside the helper (a request is served on its own connection). */
	let chain: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = chain.then(fn, fn);
		chain = next.catch(() => {});
		return next;
	};
	let lastStart = Number.NEGATIVE_INFINITY;
	let lastReboot = Number.NEGATIVE_INFINITY;

	/**
	 * neo's own update (Settings > Updates > neo) runs its installer in the transient unit `neo-update`. While it does, no apt
	 * run may start (the installer calls apt-get itself and would meet the dpkg lock) and the host must not reboot (the
	 * installer would be cut off half way). The other direction is checked in neo-update.ts.
	 */
	const refuseWhileRunning = async (
		units: AptStatusResult["units"],
	): Promise<void> => {
		// `show` answers for a unit that does not exist (not-found, inactive): an answer that is not an answer (a systemctl
		// error, a missing field) is not "nothing is running". Not knowing is a reason not to start, as in neo-update.ts.
		const update = await systemctl([
			"show",
			"-p",
			"Id",
			"-p",
			"LoadState",
			"-p",
			"ActiveState",
			"--",
			NEO_UPDATE_UNIT,
		]);
		const fields = parseShow(update.stdout)[NEO_UPDATE_UNIT] ?? {};
		const activeState = fields.ActiveState;
		if (update.code !== 0 || activeState === undefined)
			throw new NeoError(
				"UNAVAILABLE",
				"systemd did not say whether neod is being updated; try again in a moment",
			);
		if (
			fields.LoadState === "loaded" &&
			["active", "activating", "reloading", "deactivating"].includes(
				activeState,
			)
		)
			throw new NeoError(
				"CONFLICT",
				"neod is being updated; wait until that is finished",
			);
		if (UNITS.some((u) => units[u].state === "running"))
			throw new NeoError("CONFLICT", "An update run is already in progress");
	};

	/**
	 * The names the last check listed, read from its log. The log is the helper's own evidence (the unit wrote it as root), so
	 * a list the caller sends is only ever a subset of what apt said. A missing, old, linked or unfinished log is a refusal.
	 */
	async function checkedNames(): Promise<Set<string>> {
		const path = join(logDir, CHECK_LOG_FILE);
		let handle: FileHandle | undefined;
		try {
			handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			const info = await handle.stat();
			if (!info.isFile() || info.size > CHECK_LOG_MAX_BYTES)
				throw new NeoError("INVALID", "Check for updates first");
			if (now() - info.mtimeMs > APT_CHECK_MAX_AGE_MS)
				throw new NeoError(
					"INVALID",
					"The last check is too old; check for updates first",
				);
			const text = (await handle.readFile()).toString("utf8");
			try {
				return new Set(parseCheckLog(text).packages.map((p) => p.name));
			} catch {
				throw new NeoError(
					"INVALID",
					"The last check did not finish; check for updates first",
				);
			}
		} catch (error) {
			if (error instanceof NeoError) throw error;
			throw new NeoError("INVALID", "Check for updates first");
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	/** Writes the list for the unit: a temporary file next to it (never a link, never an existing file), then a rename. */
	async function writeList(
		packages: string[],
		securityKernel: boolean,
	): Promise<void> {
		// The first line of a list that may bring a security kernel; never a package name.
		const lines = securityKernel ? ["+security-kernel", ...packages] : packages;
		const final = join(logDir, UPGRADE_LIST_FILE);
		const tmp = join(
			logDir,
			`.${UPGRADE_LIST_FILE}.${randomBytes(6).toString("hex")}.tmp`,
		);
		let handle: FileHandle | undefined;
		try {
			handle = await open(
				tmp,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o644,
			);
			// The helper's umask is 0077; the unit's script runs as root, but a readable list is easier to look at.
			await handle.chmod(0o644);
			await handle.writeFile(`${lines.join("\n")}\n`);
			await handle.close();
			handle = undefined;
			await rename(tmp, final);
		} catch (error) {
			await handle?.close().catch(() => {});
			await unlink(tmp).catch(() => {});
			if (error instanceof NeoError) throw error;
			throw new NeoError(
				"UNAVAILABLE",
				"The package list could not be written",
			);
		}
	}

	function start(
		unit: AptUnit,
		/** Runs after every refusal and before the unit starts: it writes what the unit reads. */
		prepare?: () => Promise<void>,
	): Promise<AptStarted> {
		return exclusive(async () => {
			const before = await statusAll();
			await refuseWhileRunning(before);
			if (now() - lastStart < startGap)
				throw new NeoError(
					"UNAVAILABLE",
					"Another run was started a moment ago; wait a few seconds",
				);
			await prepare?.();
			lastStart = now();
			const file = APT_UNIT_FILES[unit];
			// `restart`: the unit stays "active (exited)" after a run, so `start` alone would do nothing the second time.
			const out = await systemctl(["restart", "--no-block", "--", file]);
			if (out.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					"The update unit could not be started (is it installed? run the neod installer again)",
				);
			// Wait until systemd shows the new run, to hand its invocation back.
			const old = before[unit].invocation;
			const deadline = now() + settleMs;
			let invocation: string | null = null;
			for (;;) {
				const view = (await statusAll())[unit];
				if (view.invocation !== null && view.invocation !== old) {
					invocation = view.invocation;
					break;
				}
				if (now() >= deadline) break;
				await sleep(100);
			}
			return AptStarted.parse({ ok: true, invocation });
		});
	}

	return {
		unitNames: [],
		ops: {
			"apt.check": () => start("check"),
			"apt.upgrade": ({ mode }) =>
				start(mode === "apply" ? "upgrade" : "simulate"),
			"apt.security.set": ({ enabled }) =>
				start(enabled ? "security-on" : "security-off"),

			async "apt.upgrade.list"(args) {
				// The protocol layer has parsed the arguments already; the names reach a root unit, so they are checked again here.
				const parsed = AptUpgradeListArgs.safeParse(args);
				if (!parsed.success)
					throw new NeoError("INVALID", "Not a list of package names");
				const { packages, securityKernel = false } = parsed.data;
				const listed = await checkedNames();
				const unknown = packages.find((name) => !listed.has(name));
				if (unknown !== undefined)
					throw new NeoError(
						"INVALID",
						`${unknown.slice(0, 60)} is not in the last check`,
					);
				return start("upgrade-list", () => writeList(packages, securityKernel));
			},
			"apt.needrestart.list": () => start("needrestart"),
			"apt.needrestart.restart": () => start("restart-services"),

			async "apt.status"() {
				return { units: await statusAll() };
			},

			async "apt.log"({ unit }) {
				// `unit` is an enum, so the file name is one of five constants.
				const path = join(logDir, `neo-apt-${unit}.log`);
				let handle: FileHandle | undefined;
				try {
					handle = await open(
						path,
						constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
					);
					const info = await handle.stat();
					if (!info.isFile()) return { text: "", truncated: false };
					const window = Math.min(info.size, APT_LOG_MAX_BYTES);
					const startAt = info.size - window;
					const buffer = Buffer.alloc(window);
					let read = 0;
					while (read < window) {
						const { bytesRead } = await handle.read(
							buffer,
							read,
							window - read,
							startAt + read,
						);
						if (bytesRead === 0) break;
						read += bytesRead;
					}
					return {
						text: tailText(buffer.subarray(0, read), startAt > 0),
						truncated: startAt > 0,
					};
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT")
						return { text: "", truncated: false };
					throw new NeoError("UNAVAILABLE", "The log cannot be read");
				} finally {
					await handle?.close().catch(() => {});
				}
			},

			"system.reboot": () =>
				exclusive(async () => {
					await refuseWhileRunning(await statusAll());
					if (now() - lastReboot < rebootGap)
						throw new NeoError(
							"UNAVAILABLE",
							"A reboot was asked for a moment ago",
						);
					lastReboot = now();
					const out = await systemctl(["--no-block", "reboot"]);
					if (out.code !== 0)
						throw new NeoError(
							"UNAVAILABLE",
							"systemd did not accept the reboot",
						);
					return { ok: true as const };
				}),
		},
	};
}

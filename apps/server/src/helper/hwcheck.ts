import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	type FileHandle,
	open,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import {
	HW_PACKAGES,
	HW_PART_PACKAGES,
	HWCHECK_REPORT_MAX_BYTES,
	type HwcheckStartArgs,
	type HwcheckState,
	type HwcheckStatusResult,
	type HwPackage,
	NeoError,
	SMART_TEXT_MAX_BYTES,
	type SmartReadResult,
} from "@neo/shared";
import { APT_UNIT_FILES, parseShow } from "./apt.js";
import { FIXED, LIMITS, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

// The hardware check (second box, phase 2). neo-helper cannot read a drive or test memory itself (no raw device access, no
// memory, a read-only file system), so, like the apt operations, it starts ONE fixed systemd unit that the installer put in
// /etc/systemd/system (install/units/neo-hwcheck.service, stage 78), reads its state and hands out its report. The unit runs one
// fixed script (install/hwcheck/run.sh). What reaches the script is one file, `request`, of five lines that are made here from
// enums, a run id the server made and two flags: no word of the caller is a path, a command or an option, and the script checks
// every line again. One check per box at a time; none while neod updates, an apt run runs or another check runs.

export const HWCHECK_UNIT = "neo-hwcheck.service";
/** The transient unit neo's own update runs in (helper/neo-update.ts). */
const NEO_UPDATE_UNIT = "neo-update.service";
const REQUEST_FILE = "request";
const STATUS_FILE = "status";
const REPORT_FILE = "report";
const SMART_FILE = "smart.txt";
const STATUS_MAX_BYTES = 4096;

/** The program each package puts on the box; the tool is installed when its path is there. */
export const HWCHECK_TOOLS: Readonly<Record<HwPackage, string>> = {
	fio: "/usr/bin/fio",
	// Debian 13 puts memtester in /usr/sbin (found by the real test on the dev target)
	memtester: "/usr/sbin/memtester",
	smartmontools: "/usr/sbin/smartctl",
	sysbench: "/usr/bin/sysbench",
};

export interface HwcheckDeps {
	run?: RunChild;
	systemctl?: string;
	/** The folder of the script's files (default `FIXED.hwcheckDir`); tests use a temporary one. */
	dir?: string;
	/** Where each tool is when installed; tests use temporary files. */
	tools?: Readonly<Record<HwPackage, string>>;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** How long `smart.read` waits for the unit (default 80 s). */
	smartWaitMs?: number;
	/** How often `smart.read` looks at the unit's status (default 500 ms). */
	pollMs?: number;
}

export const defaultHwcheckDeps = (): HwcheckDeps => ({
	dir: FIXED.hwcheckDir,
});

const SHOW = [
	"Id",
	"LoadState",
	"ActiveState",
	"SubState",
	"Result",
	"InvocationID",
] as const;

// Control characters other than tab and newline are taken out of text that is handed on (the report is plain text).
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const STATES: readonly HwcheckState[] = [
	"idle",
	"running",
	"done",
	"failed",
	"cancelled",
];

const isActive = (state: string | undefined): boolean =>
	["active", "activating", "reloading", "deactivating"].includes(state ?? "");

export function createHwcheckModule(deps: HwcheckDeps): OpsModule & {
	ops: Pick<
		Handlers,
		"hwcheck.start" | "hwcheck.status" | "hwcheck.cancel" | "smart.read"
	>;
} {
	const run = deps.run ?? runChild;
	const systemctlBin = deps.systemctl ?? FIXED.systemctl;
	const dir = deps.dir ?? FIXED.hwcheckDir;
	const tools = deps.tools ?? HWCHECK_TOOLS;
	const now = deps.now ?? Date.now;
	const sleep =
		deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const smartWaitMs = deps.smartWaitMs ?? 80_000;
	const pollMs = deps.pollMs ?? 500;

	const systemctl = (args: string[]) =>
		run({
			file: systemctlBin,
			args: ["--no-pager", "--no-ask-password", ...args],
			timeoutMs: LIMITS.systemctlTimeoutMs,
			maxOutputBytes: 64 * 1024,
			label: "systemctl",
		});

	/** The state of units as `systemctl show` says; an answer that is not an answer is a reason not to start. */
	async function show(
		units: string[],
	): Promise<Record<string, Record<string, string>>> {
		const out = await systemctl([
			"show",
			...SHOW.flatMap((p) => ["-p", p]),
			"--",
			...units,
		]);
		const blocks = parseShow(out.stdout);
		if (
			out.code !== 0 ||
			units.some((u) => blocks[u]?.ActiveState === undefined)
		)
			throw new NeoError(
				"UNAVAILABLE",
				"systemd did not answer; try again in a moment",
			);
		return blocks;
	}

	const running = async (): Promise<boolean> => {
		const block = (await show([HWCHECK_UNIT]))[HWCHECK_UNIT];
		return block?.LoadState === "loaded" && isActive(block.ActiveState);
	};

	/** A check does not start while neod is updated or an apt run is under way (both want the package system and the disk). */
	async function refuseWhileBusy(): Promise<void> {
		const units = [NEO_UPDATE_UNIT, ...Object.values(APT_UNIT_FILES)];
		const blocks = await show(units);
		for (const unit of units) {
			const block = blocks[unit];
			if (block?.LoadState === "loaded" && isActive(block.ActiveState))
				throw new NeoError(
					"CONFLICT",
					unit === NEO_UPDATE_UNIT
						? "neod is being updated; wait until that is finished"
						: "An update run is in progress; wait until it is finished",
				);
		}
		if (await running())
			throw new NeoError("CONFLICT", "A hardware check is already running");
	}

	async function missingPackages(): Promise<HwPackage[]> {
		const missing: HwPackage[] = [];
		for (const name of HW_PACKAGES) {
			try {
				await access(tools[name], constants.X_OK);
			} catch {
				missing.push(name);
			}
		}
		return missing;
	}

	/** One start or smart reading at a time inside the helper. */
	let chain: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = chain.then(fn, fn);
		chain = next.catch(() => {});
		return next;
	};

	/** The five lines of the request, whole or not at all (a temporary file next to it, then a rename; never a link). */
	async function writeRequest(r: {
		run: string;
		mode: "check" | "smart";
		parts: string[];
		disk: "quick" | "full";
		install: boolean;
	}): Promise<void> {
		const final = join(dir, REQUEST_FILE);
		const tmp = join(
			dir,
			`.${REQUEST_FILE}.${randomBytes(6).toString("hex")}.tmp`,
		);
		let handle: FileHandle | undefined;
		try {
			handle = await open(
				tmp,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			await handle.chmod(0o600);
			await handle.writeFile(
				`run=${r.run}\nmode=${r.mode}\nparts=${r.parts.join(",")}\ndisk=${r.disk}\ninstall=${r.install ? 1 : 0}\n`,
			);
			await handle.close();
			handle = undefined;
			await rename(tmp, final);
		} catch (error) {
			await handle?.close().catch(() => {});
			await unlink(tmp).catch(() => {});
			if (error instanceof NeoError) throw error;
			throw new NeoError(
				"UNAVAILABLE",
				"The hardware check could not be prepared (is it installed? run the neod installer again)",
			);
		}
	}

	async function forgetOutputs(): Promise<void> {
		for (const name of [STATUS_FILE, REPORT_FILE, SMART_FILE])
			await unlink(join(dir, name)).catch(() => {});
	}

	/** A small or large file of the folder as text; null when it is not there or not a plain file. */
	async function readText(
		name: string,
		maxBytes: number,
	): Promise<{ text: string; cut: boolean } | null> {
		let handle: FileHandle | undefined;
		try {
			handle = await open(
				join(dir, name),
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			const info = await handle.stat();
			if (!info.isFile()) return null;
			const size = Math.min(info.size, maxBytes);
			const buffer = Buffer.alloc(size);
			let read = 0;
			while (read < size) {
				const { bytesRead } = await handle.read(
					buffer,
					read,
					size - read,
					read,
				);
				if (bytesRead === 0) break;
				read += bytesRead;
			}
			let text = buffer.subarray(0, read).toString("utf8");
			const cut = info.size > maxBytes;
			if (cut) text = text.slice(0, Math.max(0, text.lastIndexOf("\n") + 1));
			return { text: text.replace(CONTROL, " "), cut };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// a link (ELOOP with O_NOFOLLOW) is treated as no file: it is never followed
			if (code === "ENOENT" || code === "ELOOP") return null;
			throw new NeoError(
				"UNAVAILABLE",
				"The hardware check files cannot be read",
			);
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	interface FileStatus {
		state: HwcheckState;
		run: string | null;
		part: string | null;
		percent: number;
		message: string;
		startedAt: number | null;
		endedAt: number | null;
	}

	async function readStatusFile(): Promise<FileStatus | null> {
		const file = await readText(STATUS_FILE, STATUS_MAX_BYTES);
		if (!file) return null;
		const kv: Record<string, string> = {};
		for (const line of file.text.split("\n")) {
			const at = line.indexOf("=");
			if (at > 0) kv[line.slice(0, at)] = line.slice(at + 1);
		}
		const state = STATES.find((s) => s === kv.state) ?? "failed";
		const percent = Number(kv.percent);
		const sec = (v: string | undefined): number | null => {
			const n = Number(v);
			return /^\d{1,12}$/.test(v ?? "") && n > 0 ? n * 1000 : null;
		};
		return {
			state,
			run: /^[a-f0-9]{16}$/.test(kv.run ?? "") ? (kv.run as string) : null,
			part: /^[a-z]{1,20}$/.test(kv.part ?? "") ? (kv.part as string) : null,
			percent: Number.isFinite(percent)
				? Math.min(100, Math.max(0, percent))
				: 0,
			message: (kv.message ?? "").slice(0, 200),
			startedAt: sec(kv.started),
			endedAt: sec(kv.ended),
		};
	}

	async function status(): Promise<HwcheckStatusResult> {
		const active = await running();
		const file = await readStatusFile();
		const missing = await missingPackages();
		let state: HwcheckState;
		let message = file?.message ?? "";
		if (active) state = "running";
		else if (!file) state = "idle";
		else if (file.state === "running") {
			// the unit is gone while its script said "running": it was killed (the script's own cleanup rewrites this on a normal stop)
			state = "failed";
			message = "The check stopped unexpectedly";
		} else state = file.state;
		const ended =
			state === "done" || state === "failed" || state === "cancelled";
		let report: string | null = null;
		if (ended && file?.run) {
			const text = await readText(REPORT_FILE, HWCHECK_REPORT_MAX_BYTES);
			report = text?.text ?? null;
		}
		return {
			state,
			run: file?.run ?? null,
			part: active || state === "running" ? (file?.part ?? null) : null,
			percent: state === "done" ? 100 : (file?.percent ?? 0),
			message,
			startedAt: file?.startedAt ?? null,
			endedAt: ended ? (file?.endedAt ?? null) : null,
			missing,
			report,
		};
	}

	async function restart(): Promise<void> {
		// `restart`: the unit is inactive after a run, `start` would do as well, but a unit that is stuck is replaced
		const out = await systemctl(["restart", "--no-block", "--", HWCHECK_UNIT]);
		if (out.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				"The hardware check could not be started (is it installed? run the neod installer again)",
			);
	}

	return {
		unitNames: [],
		ops: {
			"hwcheck.start": (args: HwcheckStartArgs) =>
				exclusive(async () => {
					await refuseWhileBusy();
					const missing = await missingPackages();
					const need = new Set<string>();
					for (const part of args.parts)
						for (const name of HW_PART_PACKAGES[part]) need.add(name);
					const lacking = missing.filter((name) => need.has(name));
					if (lacking.length > 0 && !args.install)
						throw new NeoError(
							"CONFLICT",
							`These packages are needed and not installed: ${lacking.join(", ")}. Ask the owner first.`,
						);
					await forgetOutputs();
					await writeRequest({
						run: args.run,
						mode: "check",
						parts: args.parts,
						disk: args.disk,
						install: args.install,
					});
					await restart();
					return { ok: true as const };
				}),

			"hwcheck.status": () => status(),

			async "hwcheck.cancel"() {
				// Idempotent: nothing running is an answer. The unit's script removes the test files when it is stopped.
				if (!(await running())) return { ok: true as const };
				const out = await systemctl(["stop", "--no-block", "--", HWCHECK_UNIT]);
				if (out.code !== 0)
					throw new NeoError(
						"UNAVAILABLE",
						"The hardware check could not be stopped",
					);
				// A stop that is already under way is not made again by a second `stop` (systemd says nothing and sends nothing), so a
				// cancel that is repeated sends the TERM itself. To the script alone, as the stop does (KillMode=mixed); a failure
				// (the unit ended in between, or systemctl did not answer in time) is no failure of the cancel.
				await systemctl([
					"kill",
					"--kill-whom=main",
					"--signal=TERM",
					"--",
					HWCHECK_UNIT,
				]).catch(() => undefined);
				return { ok: true as const };
			},

			"smart.read": () =>
				exclusive(async (): Promise<SmartReadResult> => {
					await refuseWhileBusy();
					if ((await missingPackages()).includes("smartmontools"))
						throw new NeoError(
							"UNAVAILABLE",
							"smartmontools is not installed on this box",
						);
					const id = randomBytes(8).toString("hex");
					await forgetOutputs();
					await writeRequest({
						run: id,
						mode: "smart",
						parts: [],
						disk: "quick",
						install: false,
					});
					await restart();
					const deadline = now() + smartWaitMs;
					for (;;) {
						await sleep(pollMs);
						const file = await readStatusFile();
						if (
							file &&
							file.run === id &&
							file.state !== "running" &&
							!(await running())
						) {
							if (file.state !== "done")
								throw new NeoError(
									"UNAVAILABLE",
									file.message || "The drives could not be read",
								);
							const text = await readText(SMART_FILE, SMART_TEXT_MAX_BYTES);
							return { text: text?.text ?? "", truncated: text?.cut ?? false };
						}
						if (now() >= deadline) {
							await systemctl(["stop", "--no-block", "--", HWCHECK_UNIT]);
							throw new NeoError(
								"UNAVAILABLE",
								"The drives took too long to answer",
							);
						}
					}
				}),
		},
	};
}

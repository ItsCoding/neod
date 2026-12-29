import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	type OpsFacts,
	type OpsRole,
	type OpsUnitFact,
	opsServicesOf,
	parseUnitBlocks,
	ROOT_RUN_PROPERTIES,
	ROOT_RUN_RULES,
	rootRunsOf,
} from "@neo/shared";
import { execFileResult } from "../exec.js";
import type { HostExec } from "../ports.js";

// What Settings > Power & services shows of a computer, read on that computer itself: the panel's server calls this for its own
// host, the agent for a second box (`ops.facts`). No root, no change, a few short programs with fixed arguments. Each part that
// cannot be read is null, so that nobody takes "not known" for "all is well".

const TIMEOUT_MS = 5000;

const UNIT_PROPERTIES = [
	"Id",
	"LoadState",
	"ActiveState",
	"SubState",
	"Result",
	"UnitFileState",
	"NRestarts",
	"ExecMainStatus",
	"ActiveEnterTimestamp",
	"StateChangeTimestamp",
	"MemoryCurrent",
] as const;

export interface OpsFactsDeps {
	exec?: HostExec;
	/** Default `/`: below it are `proc` and `sys`. */
	root?: string;
	now?: () => number;
}

const orNull = async <T>(read: () => Promise<T>): Promise<T | null> => {
	try {
		return await read();
	} catch {
		return null;
	}
};

/** Null for what is not there; anything else that goes wrong is thrown. */
const ifThere = <T>(read: Promise<T>): Promise<T | null> =>
	read.catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});

const number = (value: string | undefined): number | null => {
	if (!/^\d{1,15}$/.test(value ?? "")) return null;
	return Number(value);
};
/** `@1767000000` of `--timestamp=unix`; empty for never. */
const time = (value: string | undefined): number | null => {
	const seconds = number(/^@(\d+)/.exec(value ?? "")?.[1]);
	return seconds ? seconds * 1000 : null;
};
const word = (value: string | undefined): string => (value ?? "").slice(0, 40);

/** The rows of `units` from the answer of `systemctl show`; null when a unit is missing in it. */
export function unitFactsOf(
	show: string,
	units: readonly string[],
): OpsUnitFact[] | null {
	const blocks = parseUnitBlocks(show);
	const facts: OpsUnitFact[] = [];
	for (const unit of units) {
		const b = blocks.get(unit);
		if (!b?.LoadState || !b.ActiveState) return null;
		facts.push({
			unit,
			load: word(b.LoadState),
			active: word(b.ActiveState),
			sub: word(b.SubState),
			result: word(b.Result),
			enabled: word(b.UnitFileState),
			restarts: number(b.NRestarts),
			exitStatus: number(b.ExecMainStatus),
			activeSince: time(b.ActiveEnterTimestamp),
			changedAt: time(b.StateChangeTimestamp),
			memoryBytes: number(b.MemoryCurrent),
		});
	}
	return facts;
}

/**
 * How many shells tmux holds: the direct children of its servers. Asked of /proc and not of tmux, whose sockets belong to the
 * accounts that opened them.
 */
async function terminals(proc: string): Promise<number> {
	const servers = new Set<string>();
	const parents: string[] = [];
	for (const pid of await readdir(proc)) {
		if (!/^\d+$/.test(pid)) continue;
		const stat = await orNull(() => readFile(join(proc, pid, "stat"), "utf8"));
		// the name is in brackets and may hold any character, a bracket too
		const open = stat?.indexOf("(") ?? -1;
		const close = stat?.lastIndexOf(")") ?? -1;
		if (!stat || open < 0 || close < open) continue;
		if (stat.slice(open + 1, close) === "tmux: server") servers.add(pid);
		const parent = stat.slice(close + 2).split(" ")[1];
		if (parent) parents.push(parent);
	}
	return parents.filter((pid) => servers.has(pid)).length;
}

/** Whether a device, or one it is built of, is a LUKS volume. Throws when that cannot be read. */
async function encrypted(
	sys: string,
	name: string,
	depth = 0,
): Promise<boolean> {
	if (depth > 8) throw new Error("too deep");
	const dir = await realpath(join(sys, "class", "block", name));
	const uuid = await ifThere(readFile(join(dir, "dm", "uuid"), "utf8"));
	if (uuid?.startsWith("CRYPT-LUKS")) return true;
	const below = (await ifThere(readdir(join(dir, "slaves")))) ?? [];
	// a partition of a disk that is itself built of others
	if (await ifThere(readFile(join(dir, "partition"), "utf8")))
		below.push(basename(dirname(dir)));
	for (const next of below)
		if (await encrypted(sys, next, depth + 1)) return true;
	return false;
}

async function rootEncrypted(root: string): Promise<boolean | null> {
	const table = await readFile(join(root, "proc/self/mountinfo"), "utf8");
	const line = table
		.split("\n")
		.filter((l) => l.split(" ")[4] === "/")
		.at(-1);
	if (!line) return null;
	const device = line.split(" ")[2] as string;
	const source = line.split(" - ")[1]?.split(" ")[1] ?? "";
	const sys = join(root, "sys");
	// btrfs has no device number of its own here: its source names one
	const path = device.startsWith("0:")
		? source.startsWith("/dev/")
			? join(root, source)
			: null
		: join(sys, "dev", "block", device);
	if (path === null) return null;
	return await encrypted(sys, basename(await realpath(path)));
}

export async function readOpsFacts(
	role: OpsRole,
	deps: OpsFactsDeps = {},
): Promise<OpsFacts> {
	const exec = deps.exec ?? execFileResult;
	const root = deps.root ?? "/";
	const units = opsServicesOf(role).flatMap((row) => [...row.units]);
	const show = async (
		properties: readonly string[],
		names: readonly string[],
	): Promise<string> => {
		const out = await exec(
			"systemctl",
			[
				"--no-pager",
				"--no-ask-password",
				"show",
				"--timestamp=unix",
				...properties.flatMap((p) => ["-p", p]),
				"--",
				...names,
			],
			{ timeoutMs: TIMEOUT_MS },
		);
		if (out.code !== 0) throw new Error("systemd did not answer");
		return out.stdout;
	};
	const [unitShow, runShow, virt, bootId, stat, open, luks] = await Promise.all(
		[
			orNull(() => show(UNIT_PROPERTIES, units)),
			orNull(() =>
				show(
					ROOT_RUN_PROPERTIES,
					ROOT_RUN_RULES.map((rule) => rule.unit),
				),
			),
			orNull(() =>
				exec("systemd-detect-virt", ["--vm"], { timeoutMs: TIMEOUT_MS }),
			),
			orNull(() =>
				readFile(join(root, "proc/sys/kernel/random/boot_id"), "utf8"),
			),
			orNull(() => readFile(join(root, "proc/stat"), "utf8")),
			orNull(() => terminals(join(root, "proc"))),
			orNull(() => rootEncrypted(root)),
		],
	);
	const started = number(/^btime (\d+)$/m.exec(stat ?? "")?.[1]);
	const id = bootId?.trim() ?? "";
	return {
		at: (deps.now ?? Date.now)(),
		bootId: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
			? id
			: null,
		startedAt: started ? started * 1000 : null,
		// it prints `none` and fails where there is no hypervisor
		virtual:
			virt?.code === 0 ? true : virt?.stdout.trim() === "none" ? false : null,
		units: unitShow === null ? null : unitFactsOf(unitShow, units),
		runs: runShow === null ? null : (rootRunsOf(runShow)?.slice(0, 50) ?? null),
		terminals: open,
		rootEncrypted: luks,
	};
}

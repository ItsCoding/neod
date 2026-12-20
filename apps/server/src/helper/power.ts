import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import {
	NeoError,
	POWER_DOMAINS_MAX,
	POWER_UNREADABLE_MESSAGE,
	type PowerReadResult,
} from "@neo/shared";
import { FIXED, LIMITS, type Limits } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * `power.read`: the RAPL energy counters of the CPU package and its parts, for the Hardware tab of the Activity app. The kernel
 * makes `energy_uj` readable by root only (a hardening against power side channels), so a small root operation reads it and
 * hands the numbers to neo, which turns two readings into watts. READ-ONLY and argument-free (`strictObject({})`): no part of
 * a request reaches a path or a program.
 *
 * What it opens, and nothing else: it lists `/sys/class/powercap`, keeps the entries whose name is exactly
 * `intel-rapl:<n>` or `intel-rapl:<n>:<m>` (never the control type `intel-rapl` itself, never a third level), and of each
 * opens `name`, `energy_uj` and `max_energy_range_uj` (`POWER_FILES`, pinned by a test). The entries of the real /sys are
 * links into `/sys/devices/virtual/powercap`, so an entry is accepted only when its real path lies below one of the two
 * powercap directories; a link anywhere else is ignored. The files are opened with O_NOFOLLOW, as plain files only, and read
 * at most 64 bytes. The answer holds a bounded name, the energy and the wrap value of each domain, never a path or an error
 * text. A missing directory (no RAPL: a VM, a container, an AMD kernel before 5.8) is an empty list, not an error. Domains
 * that exist but none of which can be read (the files are root-only, so a sandbox or permission problem looks like this) are
 * UNAVAILABLE with a fixed text and a journal line, never an empty list: "no RAPL" and "cannot read RAPL" must differ.
 *
 * Limiter: one call a second at most. The server asks once per sampling round (5 s at the fastest), so this only stops a
 * caller that is not the server, and costs nothing for it.
 */

/** The only file names ever opened, in each domain directory. */
export const POWER_FILES = [
	"name",
	"energy_uj",
	"max_energy_range_uj",
] as const;

/** `intel-rapl:0` (a package) and `intel-rapl:0:0` (a part of it). `$` here ends the string; there is no `m` flag. */
const DOMAIN_ENTRY = /^intel-rapl:[0-9]+(?::[0-9]+)?$/;
const MAX_NAME_CHARS = 40;

export interface PowerDeps {
	/** `/sys/class/powercap`; tests use a temporary folder. */
	powercapDir: string;
	/** `/sys/devices/virtual/powercap`: where the links of the entries lead. */
	devicesDir: string;
	/** A monotonic clock (ms) for the limiter. */
	monotonic: () => number;
	/** The first `max` bytes of a file; null when it cannot be read or is not a plain file. Tests record the names. */
	readFile: (path: string, max: number) => Promise<string | null>;
	limits: Pick<Limits, "powerMinGapMs" | "powerFileBytes">;
}

export const defaultPowerDeps = (): PowerDeps => ({
	powercapDir: FIXED.powercapDir,
	devicesDir: FIXED.powercapDevicesDir,
	monotonic: () => Number(process.hrtime.bigint() / 1_000_000n),
	readFile: readSmallFile,
	limits: LIMITS,
});

/** A plain file opened without following a link at its last name, at most `max` bytes. Null on any failure. */
export async function readSmallFile(
	path: string,
	max: number,
): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		if (!(await handle.stat()).isFile()) return null;
		const buffer = Buffer.alloc(max);
		const { bytesRead } = await handle.read(buffer, 0, max, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => {});
	}
}

/** A whole non-negative decimal of at most 18 digits, as the kernel prints the counters; anything else is null. */
const wholeNumber = (text: string | null): number | null => {
	const trimmed = (text ?? "").trim();
	if (!/^[0-9]{1,18}$/.test(trimmed)) return null;
	const n = Number(trimmed);
	// above 2^53 the number would be rounded (and the schema refuses it): not a counter we can use
	return Number.isSafeInteger(n) ? n : null;
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** `intel-rapl:0`, `intel-rapl:0:0`, `intel-rapl:1`, `intel-rapl:2`, ..., `intel-rapl:10`: by the numbers, not the letters. */
const byNumbers = (a: string, b: string): number => {
	const na = a.split(":").slice(1).map(Number);
	const nb = b.split(":").slice(1).map(Number);
	for (let i = 0; i < Math.min(na.length, nb.length); i += 1)
		if (na[i] !== nb[i]) return (na[i] as number) - (nb[i] as number);
	return na.length - nb.length;
};

const inside = (path: string, root: string): boolean =>
	path.startsWith(root.endsWith(sep) ? root : root + sep);

export function createPowerModule(
	deps: PowerDeps,
): OpsModule & { ops: Pick<Handlers, "power.read"> } {
	let last = Number.NEGATIVE_INFINITY;

	/** The directory an entry really is, when it lies below one of the two powercap directories; else null. */
	async function resolveEntry(
		entry: string,
		roots: string[],
	): Promise<string | null> {
		try {
			const real = await realpath(join(deps.powercapDir, entry));
			return roots.some((root) => inside(real, root)) ? real : null;
		} catch {
			return null;
		}
	}

	async function read(): Promise<PowerReadResult> {
		const gap = deps.limits.powerMinGapMs;
		const t = deps.monotonic();
		if (t - last < gap)
			throw new NeoError(
				"UNAVAILABLE",
				"Power readings are limited to one a second",
			);
		last = t;

		let entries: string[];
		try {
			entries = (await readdir(deps.powercapDir))
				.filter((name) => DOMAIN_ENTRY.test(name))
				.sort(byNumbers);
		} catch {
			return { domains: [] };
		}
		const roots: string[] = [];
		for (const dir of [deps.powercapDir, deps.devicesDir])
			try {
				roots.push(await realpath(dir));
			} catch {
				// a directory that does not exist accepts nothing
			}

		const max = deps.limits.powerFileBytes;
		const domains: PowerReadResult["domains"] = [];
		let candidates = 0;
		for (const entry of entries) {
			if (domains.length >= POWER_DOMAINS_MAX) break;
			const real = await resolveEntry(entry, roots);
			if (real === null) continue;
			candidates += 1;
			const [name, energy, range] = await Promise.all(
				POWER_FILES.map((file) => deps.readFile(join(real, file), max)),
			);
			const energyUj = wholeNumber(energy ?? null);
			const rangeUj = wholeNumber(range ?? null);
			const label = (name ?? "")
				.replace(CONTROL, " ")
				.trim()
				.slice(0, MAX_NAME_CHARS);
			if (
				energyUj === null ||
				rangeUj === null ||
				rangeUj <= 0 ||
				energyUj > rangeUj ||
				label === ""
			)
				continue;
			domains.push({ name: label, energyUj, rangeUj });
		}
		if (candidates > 0 && domains.length === 0)
			throw new NeoError("UNAVAILABLE", POWER_UNREADABLE_MESSAGE);
		return { domains };
	}

	return { ops: { "power.read": read }, unitNames: [] };
}

export const defaultPowerModule = (): ReturnType<typeof createPowerModule> =>
	createPowerModule(defaultPowerDeps());

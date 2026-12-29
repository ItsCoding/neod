import { NeoError } from "@neo/shared";
import type { FileRight } from "../ports.js";

/** The label every throwaway container of the TV-versions feature carries, so a restart can find leftovers. */
export const MEDIA_LABEL = "dev.neo.media";
export const MEDIA_LABEL_FILTER = `${MEDIA_LABEL}=1` as const;

/**
 * One field of a `--mount` value. Docker parses the value as one CSV record (Go's encoding/csv), so a field with a comma or a
 * double quote is wrapped in double quotes and its own quotes are doubled; `=` needs nothing (Docker splits at the first one).
 */
export const csvField = (field: string): string =>
	/[,"]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;

const FILE_RIGHTS: ReadonlySet<string> = new Set<FileRight>([
	"CHOWN",
	"DAC_OVERRIDE",
	"DAC_READ_SEARCH",
	"FOWNER",
	"FSETID",
	"SETFCAP",
]);

const inRange = (value: number, min: number, max: number) =>
	Number.isInteger(value) && value >= min && value <= max;

/** The `docker run` flags for a device, extra groups, a CPU weight and confinement; throws INVALID before anything runs. */
export function runOnceHostFlags(spec: {
	devices?: string[];
	groupAdd?: string[];
	cpuShares?: number;
	confined?: {
		memoryMiB: number;
		pids: number;
		cpus: number;
		rights?: readonly string[];
	};
	joinNetwork?: string;
}): string[] {
	const flags: string[] = [];
	if (
		spec.joinNetwork !== undefined &&
		// a user network of a container only: never the host's, another container's namespace or the default bridge
		(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(spec.joinNetwork) ||
			["host", "none", "bridge", "default"].includes(spec.joinNetwork))
	)
		throw new NeoError("INVALID", "not a network a container can join");
	if (spec.confined) {
		const { memoryMiB, pids, cpus, rights = [] } = spec.confined;
		if (rights.some((right) => !FILE_RIGHTS.has(right)))
			throw new NeoError("INVALID", "not a right a container is given");
		if (
			!inRange(memoryMiB, 64, 65536) ||
			!inRange(pids, 8, 4096) ||
			!inRange(cpus, 1, 64)
		)
			throw new NeoError("INVALID", "not a valid limit");
		flags.push(
			"--read-only",
			"--tmpfs",
			"/tmp:rw,noexec,nosuid,size=64m",
			"--cap-drop=ALL",
			...rights.map((right) => `--cap-add=${right}`),
			"--security-opt=no-new-privileges",
			// what it says goes to neo, not into Docker's log files
			"--log-driver=none",
			"--memory",
			`${memoryMiB}m`,
			"--memory-swap",
			`${memoryMiB}m`,
			"--pids-limit",
			String(pids),
			"--cpus",
			String(cpus),
		);
	}
	for (const d of spec.devices ?? []) {
		if (
			!/^\/dev\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(d) ||
			d.split("/").includes("..")
		)
			throw new NeoError("INVALID", "not a valid device path");
		flags.push("--device", `${d}:${d}`);
	}
	for (const g of spec.groupAdd ?? []) {
		if (!/^[0-9]{1,10}$/.test(g))
			throw new NeoError("INVALID", "a group must be a numeric id");
		flags.push("--group-add", g);
	}
	if (spec.cpuShares !== undefined) {
		if (
			!Number.isInteger(spec.cpuShares) ||
			spec.cpuShares < 2 ||
			spec.cpuShares > 262144
		)
			throw new NeoError(
				"INVALID",
				"cpuShares must be an integer from 2 to 262144",
			);
		flags.push("--cpu-shares", String(spec.cpuShares));
	}
	return flags;
}

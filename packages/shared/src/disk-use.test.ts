import { describe, expect, test } from "vitest";
import { AgentControlOut, parseWireLine } from "./agent-wire.js";
import {
	DISK_COUNTER_DISKS_MAX,
	DISK_COUNTER_GROUPS_MAX,
	DISK_COUNTER_IO_MAX,
	DISK_COUNTER_PATH_MAX,
	DiskCounters,
} from "./disk-use.js";

const MOST = Number.MAX_SAFE_INTEGER;

/** The largest answer the schema takes: every list full, every number long, every character of a path escaped in JSON. */
function largest(): DiskCounters {
	const dev = `nvme${"9".repeat(28)}`;
	return {
		bootId: "a".repeat(64),
		uptimeMs: MOST,
		disks: Array.from({ length: DISK_COUNTER_DISKS_MAX }, () => ({
			name: dev,
			seq: MOST,
			sizeBytes: MOST,
			readBytes: MOST,
			writeBytes: MOST,
		})),
		groups: Array.from({ length: DISK_COUNTER_GROUPS_MAX }, () => ({
			path: "\\".repeat(DISK_COUNTER_PATH_MAX),
			id: MOST,
			io: Array.from({ length: DISK_COUNTER_IO_MAX }, () => ({
				dev,
				layer: "crypt" as const,
				readBytes: MOST,
				writeBytes: MOST,
			})),
		})),
		truncated: false,
	};
}

describe("DiskCounters", () => {
	test("the largest answer of disk.counters fits one line of the agent's session", () => {
		const result = largest();
		expect(DiskCounters.safeParse(result).success).toBe(true);
		const line = JSON.stringify({ id: 2 ** 31 - 1, ok: true, result });
		expect(parseWireLine(line, AgentControlOut)).toMatchObject({ ok: true });
	});

	test("a cgroup without io.stat and one without I/O yet are told apart", () => {
		const one = (io: unknown) => ({
			...largest(),
			groups: [{ path: "system.slice/neo.service", id: 1, io }],
		});
		expect(DiskCounters.parse(one(null)).groups[0]?.io).toBeNull();
		expect(DiskCounters.parse(one([])).groups[0]?.io).toEqual([]);
		expect(DiskCounters.safeParse(one(undefined)).success).toBe(false);
	});

	test("a box can send no path as a device name and no unsafe number", () => {
		const disk = largest().disks[0];
		for (const bad of [
			{ name: "/dev/sda" },
			{ name: "../x" },
			{ readBytes: MOST + 2 },
			{ writeBytes: -1 },
		])
			expect(
				DiskCounters.safeParse({
					...largest(),
					disks: [{ ...disk, ...bad }],
				}).success,
				JSON.stringify(bad),
			).toBe(false);
	});
});

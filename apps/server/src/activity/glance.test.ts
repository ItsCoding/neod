import type { ActivitySnapshot, HardwareLive } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { glanceValues } from "./glance.js";

const row = (kind: string, key: string, patch: object = {}) =>
	({ kind, key, cpuPct: 0, memBytes: 0, ...patch }) as never;

const snapshot = (rows: never[]): ActivitySnapshot => ({
	at: 5,
	hostCpuCount: 4,
	memTotalBytes: 100,
	sources: {
		cgroups: { ok: true, reason: null },
		docker: { ok: true, reason: null },
		libvirt: { ok: true, reason: null },
	},
	rows,
});

const hardware = (temps: [string, number][]) =>
	({
		temps: temps.map(([name, celsius]) => ({
			name,
			celsius,
			highCelsius: null,
		})),
	}) as unknown as HardwareLive;

describe("the numbers Home shows of a computer", () => {
	const host = row("host", "host", {
		cpuPct: 12,
		usedBytes: 40,
		totalBytes: 100,
		memBytes: 40,
	});

	test("processor, memory and the fullest file system", () => {
		const got = glanceValues(
			snapshot([
				host,
				row("disk", "/", { usedBytes: 10, totalBytes: 100 }),
				row("disk", "/srv", { usedBytes: 9, totalBytes: 10 }),
				row("disk", "/empty", { usedBytes: 0, totalBytes: 0 }),
			]),
			null,
		);
		expect(got).toEqual({
			at: 5,
			cpuPct: 12,
			memUsedBytes: 40,
			memTotalBytes: 100,
			tempC: null,
			disk: { mount: "/srv", usedBytes: 9, totalBytes: 10 },
		});
	});

	test.each([
		[
			"an AMD processor's",
			[
				["nvme Composite", 40],
				["Tctl", 61],
			],
			61,
		],
		[
			"an Intel processor's package",
			[
				["coretemp Core 0", 70],
				["coretemp Package id 0", 58],
			],
			58,
		],
		["none when there is neither", [["nvme Composite", 40]], null],
	] as const)("the temperature is %s", (_what, temps, expected) => {
		const got = glanceValues(
			snapshot([host]),
			hardware(temps as unknown as [string, number][]),
		);
		expect(got?.tempC).toBe(expected);
	});

	test("nothing before there is a round of the computer itself", () => {
		expect(glanceValues(null, null)).toBeNull();
		expect(glanceValues(snapshot([]), null)).toBeNull();
	});
});

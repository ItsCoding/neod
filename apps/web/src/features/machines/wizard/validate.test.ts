import { MachineName } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { CAPACITY, ISO_IMAGES } from "@/features/machines/test-fixtures";
import { initialState } from "@/features/machines/wizard/state";
import {
	diskFits,
	macError,
	nameError,
	ramFit,
	stepError,
} from "@/features/machines/wizard/validate";

const NAMES = [
	"a",
	"-x",
	"A-b",
	"x".repeat(41),
	"a b",
	"dev-debian-01",
	"ab",
	"9lives",
	"under_score",
	"",
];

describe("name rules", () => {
	it("agree with MachineName for every sample name", () => {
		for (const name of NAMES) {
			const expected = MachineName.safeParse(name).success;
			expect(nameError(name, []) === null, name).toBe(expected);
		}
	});

	it("refuses a name that is already taken", () => {
		expect(nameError("haos", ["haos"])).toMatch(/already exists/);
		expect(nameError("haos", ["other"])).toBeNull();
	});
});

describe("MAC address rule", () => {
	it("accepts empty (generated) and unicast addresses", () => {
		expect(macError("")).toBeNull();
		expect(macError("52:54:00:12:34:56")).toBeNull();
	});

	it("refuses a multicast first octet and malformed text", () => {
		expect(macError("01:00:5e:00:00:01")).not.toBeNull();
		expect(macError("52:54:00:12:34")).not.toBeNull();
	});
});

describe("host fit", () => {
	it("reports fits, tight and no against the unassigned memory", () => {
		// 8192 MiB free on the fixture host.
		expect(ramFit(4096, CAPACITY).state).toBe("fits");
		expect(ramFit(7000, CAPACITY).state).toBe("tight");
		expect(ramFit(9000, CAPACITY).state).toBe("no");
	});

	it("refuses a disk larger than the free space", () => {
		expect(diskFits(40, CAPACITY)).toBe(true);
		expect(diskFits(600, CAPACITY)).toBe(false);
	});

	it("gives the step error of a disk larger than the free space", () => {
		const state = initialState({
			taken: [],
			isos: ISO_IMAGES,
			machines: [],
			bridged: true,
			natAvailable: true,
		});
		const error = stepError(
			"disk",
			{ ...state, diskGiB: 600 },
			{ capacity: CAPACITY, taken: [] },
		);
		expect(error).toMatch(/larger than the free space/);
	});
});

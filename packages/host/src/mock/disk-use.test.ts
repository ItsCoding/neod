import { DriveList, DriveReading } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	MOCK_DRIVE_SCENARIOS,
	type MockDriveScenario,
	mockDriveHistory,
	mockDriveScenario,
} from "./disk-use.js";
import { createMockHelper } from "./helper.js";

// The drive health of the mock host: what `drive.health` answers for each drive of this box and of the second box in every
// situation of the page (`NEO_MOCK_DRIVE_HEALTH`), and the 30 days written that are seeded with it.

afterEach(() => vi.useRealTimers());

async function readings(scenario: MockDriveScenario, secondBox = false) {
	const helper = createMockHelper({
		driveHealth: scenario,
		driveHealthMs: 0,
		usbStick: !secondBox,
		secondBox,
	});
	const { drives } = DriveList.parse(await helper.call("disk.drives", {}));
	return Promise.all(
		drives.map(async (drive) => ({
			drive,
			reading: DriveReading.parse(
				await helper.call("drive.health", { driveId: drive.id }),
			),
		})),
	);
}
const reading = async (
	scenario: MockDriveScenario,
	device: string,
	secondBox = false,
) => {
	const found = (await readings(scenario, secondBox)).find(
		(r) => r.drive.path === `/dev/${device}`,
	);
	if (!found) throw new Error(`no ${device}`);
	return found.reading;
};

describe("NEO_MOCK_DRIVE_HEALTH", () => {
	test("is healthy when it is not set or not known", () => {
		expect(mockDriveScenario(undefined)).toBe("healthy");
		expect(mockDriveScenario("nonsense")).toBe("healthy");
		expect(mockDriveScenario("worn")).toBe("worn");
		expect(MOCK_DRIVE_SCENARIOS).toEqual([
			"healthy",
			"worn",
			"failing",
			"unused",
			"nowear",
			"twodays",
			"notool",
			"boxoff",
		]);
	});

	test("every drive of both boxes answers in every situation", async () => {
		for (const scenario of MOCK_DRIVE_SCENARIOS) {
			expect(await readings(scenario)).toHaveLength(4);
			expect(await readings(scenario, true)).toHaveLength(1);
		}
	});

	test("the USB stick passes no health data on", async () => {
		expect(await reading("healthy", "sdc")).toMatchObject({
			state: "unsupported",
			reason: "usb-adapter",
			wearPercent: null,
			written: null,
		});
	});

	test("the second box has its system drive only", async () => {
		const found = await readings("healthy", true);
		expect(found.map((f) => [f.drive.path, f.drive.lockedReason])).toEqual([
			["/dev/nvme0n1", "Holds the system"],
		]);
		expect(found[0]?.reading).toMatchObject({
			state: "ok",
			wearPercent: 2,
			written: { bytes: 3.2e12 },
		});
	});

	test("healthy, worn and failing differ in the system drive of this box", async () => {
		expect(await reading("healthy", "nvme0n1")).toMatchObject({
			wearPercent: 4,
			written: { bytes: 14.2e12 },
			passed: true,
		});
		expect(await reading("worn", "nvme0n1")).toMatchObject({
			wearPercent: 71,
			written: { bytes: 41.3e12 },
		});
		expect(await reading("failing", "nvme0n1")).toMatchObject({
			passed: false,
			mediaErrors: 152,
			sparePercent: 4,
			spareLimit: 10,
			criticalWarning: 1,
			selfTest: { passed: false },
		});
	});

	test("nowear: the data disk says how much was written but not how worn it is", async () => {
		expect(await reading("nowear", "sda")).toMatchObject({
			state: "ok",
			wearPercent: null,
			written: { bytes: 6.2e12 },
		});
		expect((await reading("healthy", "sda")).wearPercent).toBe(6);
	});

	test("notool: the tool is missing on the second box only", async () => {
		expect((await reading("notool", "nvme0n1", true)).state).toBe("no-tool");
		expect((await reading("notool", "nvme0n1")).state).toBe("ok");
	});

	test("an unknown drive is not there", async () => {
		const helper = createMockHelper({ driveHealthMs: 0 });
		await expect(
			helper.call("drive.health", { driveId: "nothing" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("the answer takes half a second", async () => {
		vi.useFakeTimers();
		const helper = createMockHelper();
		const { drives } = await helper.call("disk.drives", {});
		let done = false;
		const asked = helper
			.call("drive.health", { driveId: drives[0]?.id ?? "" })
			.then(() => {
				done = true;
			});
		await vi.advanceTimersByTimeAsync(499);
		expect(done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await asked;
		expect(done).toBe(true);
	});
});

describe("the seeded days", () => {
	const GB = 1e9;
	const mean = (days: readonly number[]) =>
		days.reduce((a, b) => a + b, 0) / days.length;
	const of = async (
		scenario: MockDriveScenario,
		box: "local" | "second",
		device: string,
	) => {
		const list = await readings(scenario, box === "second");
		const id = list.find((r) => r.drive.path === `/dev/${device}`)?.drive.id;
		const found = mockDriveHistory(scenario).find(
			(h) => h.box === box && h.driveId === id,
		);
		if (!found) throw new Error(`no history of ${box} ${device}`);
		return found;
	};

	test("30 days before today for every drive, averaging what the situation says", async () => {
		for (const history of mockDriveHistory("healthy"))
			expect(history.days).toHaveLength(30);
		expect(mockDriveHistory("healthy")).toHaveLength(5);
		expect(mean((await of("healthy", "local", "nvme0n1")).days)).toBe(40 * GB);
		expect(mean((await of("worn", "local", "nvme0n1")).days)).toBe(200 * GB);
		expect(mean((await of("healthy", "second", "nvme0n1")).days)).toBe(90 * GB);
		expect(mean((await of("healthy", "local", "sdb")).days)).toBe(0);
		expect(
			(await of("healthy", "local", "sdc")).days.filter((d) => d > 0),
		).toHaveLength(4);
	});

	// a total below what neod counted is not shown, so a seed above it would hide the drive's own figure
	test("no drive was seeded with more than it says was written to it", async () => {
		for (const scenario of MOCK_DRIVE_SCENARIOS)
			for (const box of ["local", "second"] as const)
				for (const { drive, reading } of await readings(
					scenario,
					box === "second",
				)) {
					if (!reading.written) continue;
					const { days } = await of(scenario, box, drive.path.slice(5));
					expect(
						days.reduce((a, b) => a + b, 0),
						`${scenario} ${box} ${drive.path}`,
					).toBeLessThan(reading.written.bytes ?? 0);
				}
	});

	test("twodays: two days only", async () => {
		expect((await of("twodays", "local", "nvme0n1")).days).toEqual([
			36 * GB,
			44 * GB,
		]);
		expect((await of("twodays", "second", "nvme0n1")).days).toEqual([
			120 * GB,
			550 * GB,
		]);
	});

	test("boxoff: the second box was last read yesterday at 21:40", async () => {
		const box = await of("boxoff", "second", "nvme0n1");
		expect(box.lastRead).toEqual({ daysAgo: 1, hour: 21, minute: 40 });
		expect(box.days[0]).toBe(71 * GB);
		expect((await of("healthy", "second", "nvme0n1")).lastRead).toBeUndefined();
	});
});

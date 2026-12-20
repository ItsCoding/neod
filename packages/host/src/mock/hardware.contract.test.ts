import { expect, test } from "vitest";
import { runHardwareContract } from "../contract/hardware.contract.js";
import { createMockHardware } from "./hardware.js";

const make = () => {
	let now = 1_800_000_000_000;
	return createMockHardware({
		clock: () => {
			now += 5000;
			return now;
		},
	});
};

runHardwareContract(make);

test("the mock has 12 threads on 6 cores, a Tctl temperature, a GPU, one disk and one NFS share", async () => {
	const reading = await make().read();
	expect(reading.threads).toHaveLength(12);
	expect(new Set(reading.threads.map((t) => t.core)).size).toBe(6);
	expect(
		reading.temps.some((t) => t.chip === "k10temp" && t.label === "Tctl"),
	).toBe(true);
	expect(reading.gpu?.vramTotal).toBeGreaterThan(0);
	expect(reading.disks.map((d) => d.name)).toEqual(["sda"]);
	expect(reading.nfs.map((m) => m.name)).toEqual(["movies"]);
});

test("the mock's rates are plausible over a minute (usage within 0..100, no thread above its total)", async () => {
	let now = 1_800_000_000_000;
	const driver = createMockHardware({ clock: () => now });
	const a = await driver.read();
	now += 60_000;
	const b = await driver.read();
	for (const [i, t] of b.threads.entries()) {
		const before = a.threads[i];
		const usage =
			((t.busy - (before?.busy ?? 0)) / (t.total - (before?.total ?? 0))) * 100;
		expect(usage).toBeGreaterThanOrEqual(0);
		expect(usage).toBeLessThanOrEqual(100);
	}
});

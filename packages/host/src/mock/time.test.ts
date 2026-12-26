import { afterEach, describe, expect, test, vi } from "vitest";
import { createMockHelper } from "./helper.js";
import { createMockHostSettings, createMockTime } from "./time.js";

afterEach(() => vi.useRealTimers());

function rig() {
	vi.useFakeTimers();
	const settings = createMockHostSettings({ restartMs: 1000 });
	const time = createMockTime(settings);
	const helper = createMockHelper({ hostSettings: settings });
	return { time, helper };
}

describe("the mock host's clock, zone and name", () => {
	test("is made up, never this computer's", async () => {
		const { time } = rig();
		await expect(time.hostName()).resolves.toBe("neo-host");
		await expect(time.status()).resolves.toEqual({
			zone: "Europe/Berlin",
			ntp: { supported: true, enabled: true, synchronized: true },
		});
		expect(await time.zones()).toContain("Asia/Kolkata");
		expect(time.running()).toMatchObject({
			zone: "Europe/Berlin",
			hostName: "neo-host",
		});
	});

	test("a new zone is there at once, neod takes it with its restart", async () => {
		const { time, helper } = rig();
		const before = time.running().id;
		await helper.call("host.timezone.set", { zone: "Asia/Tokyo" });
		await expect(time.status()).resolves.toMatchObject({ zone: "Asia/Tokyo" });
		vi.advanceTimersByTime(5000);
		expect(time.running()).toMatchObject({
			id: before,
			zone: "Europe/Berlin",
		});
		await helper.call("host.neod.restart", {});
		vi.advanceTimersByTime(1000);
		expect(time.running().zone).toBe("Asia/Tokyo");
		expect(time.running().id).not.toBe(before);
	});

	test("a zone the host does not list is refused", async () => {
		const { time, helper } = rig();
		await expect(
			helper.call("host.timezone.set", { zone: "Mars/Olympus" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(time.status()).resolves.toMatchObject({
			zone: "Europe/Berlin",
		});
	});

	test("automatic time goes off and on again, without a restart", async () => {
		const { time, helper } = rig();
		const before = time.running().id;
		await helper.call("host.ntp.set", { enabled: false });
		await expect(time.status()).resolves.toMatchObject({
			ntp: { enabled: false, synchronized: false },
		});
		await helper.call("host.ntp.set", { enabled: true });
		await expect(time.status()).resolves.toMatchObject({
			ntp: { enabled: true, synchronized: true },
		});
		vi.advanceTimersByTime(5000);
		expect(time.running().id).toBe(before);
	});

	test("the helper answers the check", async () => {
		const { helper } = rig();
		await expect(helper.call("host.settings.check", {})).resolves.toEqual({
			ok: true,
		});
	});
});

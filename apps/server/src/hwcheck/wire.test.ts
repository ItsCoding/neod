import type { BoxId } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	busyReason,
	HWCHECK_BUSY_TEXT,
	holdsThisBox,
	hwcheckJobGuard,
} from "./wire.js";

const jobs = (...kinds: string[]) => ({
	list: () => kinds.map((kind) => ({ kind })) as never,
});
const boxes = (step?: string) => ({
	list: () =>
		[
			{ id: "local", name: "neo-host" },
			{
				id: "box-0a1b2c3d",
				name: "box-2",
				...(step ? { update: { step, message: null } } : {}),
			},
		] as never,
});

describe("busyReason", () => {
	test.each([
		["vm.backup", /backup/i],
		["server.backup", /backup/i],
		["vm.restore", /restore/i],
		["icloud.move", /move/i],
		["takeout.move", /move/i],
		["disk.scan", /disk job/i],
		["disk.export", /disk job/i],
		["autoupdate.run", /update/i],
	])("%s on this box makes the check wait", async (kind, text) => {
		const busy = busyReason({
			jobs: jobs(kind),
			ownUpdateRunning: async () => false,
		});
		expect(await busy("local")).toMatch(text);
	});

	test("nothing busy: null", async () => {
		const busy = busyReason({
			jobs: jobs("catalog.refresh", "geoip.update"),
			ownUpdateRunning: async () => false,
		});
		expect(await busy("local")).toBeNull();
	});

	test("the server's own update makes it wait; a failing look at it does not", async () => {
		expect(
			await busyReason({ jobs: jobs(), ownUpdateRunning: async () => true })(
				"local",
			),
		).toMatch(/being updated/);
		expect(
			await busyReason({
				jobs: jobs(),
				ownUpdateRunning: async () => {
					throw new Error("no file");
				},
			})("local"),
		).toBeNull();
	});

	test("another box waits while it is being updated, not for jobs of box 1", async () => {
		const id = "box-0a1b2c3d" as BoxId;
		expect(
			await busyReason({
				jobs: jobs("vm.backup"),
				boxes: boxes("installing"),
			})(id),
		).toMatch(/box-2 is being updated/);
		expect(
			await busyReason({ jobs: jobs("vm.backup"), boxes: boxes("current") })(
				id,
			),
		).toBeNull();
		expect(
			await busyReason({ jobs: jobs("vm.backup"), boxes: boxes() })(id),
		).toBeNull();
	});
});

describe("heavy work while a check runs", () => {
	const running = (on: boolean) => ({
		isRunning: (box: string) => on && box === "local",
	});

	test.each([
		"vm.backup",
		"vm.restore",
		"server.backup",
		"neo.backup",
		"icloud.sync",
		"icloud.move",
		"takeout.import",
		"machine.create",
		"iso.download",
		"image.pull",
		"image.build",
		"stack.deploy",
		"disk.scan",
		"autoupdate.run",
		"maintenance.vm.upgrade",
	] as const)("%s does not start beside a check on this box", (kind) => {
		expect(hwcheckJobGuard(running(true))(kind)).toBe(HWCHECK_BUSY_TEXT);
	});

	test("the reason starts with busy:, so a scheduler takes it for 'try again later'", () => {
		expect(HWCHECK_BUSY_TEXT).toMatch(/^busy: /);
	});

	test("light jobs and every job without a check are not held", () => {
		expect(hwcheckJobGuard(running(true))("catalog.refresh")).toBeNull();
		expect(hwcheckJobGuard(running(true))("geoip.update")).toBeNull();
		expect(hwcheckJobGuard(running(false))("vm.backup")).toBeNull();
		expect(hwcheckJobGuard(undefined)("vm.backup")).toBeNull();
	});

	test("the same kinds make a check wait (both ways use one list)", async () => {
		for (const kind of [
			"stack.deploy",
			"image.pull",
			"machine.create",
		] as const)
			expect(
				await busyReason({
					jobs: jobs(kind),
					ownUpdateRunning: async () => false,
				})("local"),
			).toMatch(/is running on this server/);
	});

	test("holdsThisBox looks at box 1 only", () => {
		expect(holdsThisBox(running(true))).toBe(true);
		expect(holdsThisBox(running(false))).toBe(false);
		expect(holdsThisBox(undefined)).toBe(false);
	});
});

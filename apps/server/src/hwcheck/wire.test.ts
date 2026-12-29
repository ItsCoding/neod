import type { BoxId } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	busyReason,
	HWCHECK_BOX_BUSY_TEXT,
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
		["disk.attach", /disk job/i],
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

	test("a drive being set up or formatted makes a check on this server wait, not one on another box", async () => {
		const why = "A disk is being set up or formatted. Wait until that is done.";
		const busy = busyReason({
			jobs: jobs("disk.attach"),
			diskWork: () => why,
			ownUpdateRunning: async () => false,
		});
		expect(await busy("local")).toBe(why);
		expect(
			await busyReason({ jobs: jobs(), boxes: boxes(), diskWork: () => why })(
				"box-0a1b2c3d" as BoxId,
			),
		).toBeNull();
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
			await busyReason({ jobs: jobs(), boxes: boxes("failed") })(id),
		).toMatch(/box-2 .*could not be updated/);
		expect(
			await busyReason({ jobs: jobs("vm.backup"), boxes: boxes("current") })(
				id,
			),
		).toBeNull();
		expect(
			await busyReason({ jobs: jobs("vm.backup"), boxes: boxes() })(id),
		).toBeNull();
	});

	test("a heavy job that works on another box makes a check there wait; a light one does not", async () => {
		const id = "box-0a1b2c3d" as BoxId;
		const on = (...kinds: string[]) => ({
			list: () => [] as never,
			activeOn: (box: BoxId) =>
				(box === id ? kinds.map((kind) => ({ kind })) : []) as never,
		});
		expect(
			await busyReason({ jobs: on("machine.create"), boxes: boxes() })(id),
		).toMatch(/A machine creation is running on box-2/);
		expect(
			await busyReason({ jobs: on("catalog.refresh"), boxes: boxes() })(id),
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
		"disk.attach",
		"docker.images-move",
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

	test("a heavy job for another box does not start while that box is checked; other boxes and light jobs are not held", () => {
		const id = "box-0a1b2c3d" as BoxId;
		const onBox = { isRunning: (box: string) => box === id };
		expect(hwcheckJobGuard(onBox)("machine.create", [id])).toBe(
			HWCHECK_BOX_BUSY_TEXT,
		);
		expect(HWCHECK_BOX_BUSY_TEXT).toMatch(/^busy: /);
		expect(hwcheckJobGuard(onBox)("machine.create", [])).toBeNull();
		expect(
			hwcheckJobGuard(onBox)("machine.create", ["box-99999999" as BoxId]),
		).toBeNull();
		expect(hwcheckJobGuard(onBox)("catalog.refresh", [id])).toBeNull();
		// a check on this box still holds back work for another box: its process runs here
		expect(hwcheckJobGuard(running(true))("machine.create", [id])).toBe(
			HWCHECK_BUSY_TEXT,
		);
	});

	test("holdsThisBox looks at box 1 only", () => {
		expect(holdsThisBox(running(true))).toBe(true);
		expect(holdsThisBox(running(false))).toBe(false);
		expect(holdsThisBox(undefined)).toBe(false);
	});
});

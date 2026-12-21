import type { BoxId } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { busyReason } from "./wire.js";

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
			jobs: jobs("catalog.refresh", "stack.deploy"),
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

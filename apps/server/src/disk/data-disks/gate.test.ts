import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createBlockGate } from "./gate.js";
import type { DiskNow } from "./service.js";

// The storage gate of data disks: which paths of a stack need one, when a start is refused, when what runs has to stop.

const disk = (over: Partial<DiskNow> = {}): DiskNow => ({
	slot: "disk1",
	name: "Films",
	state: "ready",
	removable: false,
	used: false,
	keyOpen: false,
	readyAt: 0,
	...over,
});

const gateOf = (
	now: DiskNow | null,
	at = 60_000,
	mounted: () => Promise<string> = async () => "/srv/disks/disk1",
) =>
	createBlockGate(
		() => ({
			lookAt: async () => now,
			ensureMounted: mounted,
			about: () =>
				now && {
					diskId: "a".repeat(32),
					encrypted: false,
					setUpAt: 1000,
					...now,
				},
		}),
		() => at,
	);

const dep = { kind: "block", slot: "disk1" } as const;

describe("the gate of data disks", () => {
	test("a path on a data disk needs that disk, and no other path does", () => {
		const gate = gateOf(null);
		expect(
			gate.depsOf([
				"/srv/disks/disk1/apps/films",
				"/srv/disks/disk3",
				"/srv/x/../disks/disk2/a",
				"/srv/disks/disk9/a",
				"/srv/disks",
				"/srv/stacks/app",
				"/mnt/neo/nas/srv/disks/disk4",
			]),
		).toEqual([dep, { ...dep, slot: "disk3" }, { ...dep, slot: "disk2" }]);
	});

	test("a start connects the disk, and is refused with why it cannot", async () => {
		expect(await gateOf(disk()).ready(dep)).toEqual({
			ok: true,
			message: null,
		});
		const gone = gateOf(disk(), 0, async () => {
			throw new NeoError("UNAVAILABLE", "The disk Films is not connected");
		});
		expect(await gone.ready(dep)).toEqual({
			ok: false,
			message: "The disk Films is not connected",
		});
		const none = gateOf(null, 0, async () => {
			throw new NeoError("NOT_FOUND", "There is no disk there");
		});
		expect(await none.ready(dep)).toEqual({
			ok: false,
			message: "There is no data disk at /srv/disks/disk1",
		});
	});

	test("what waits is started once the disk has been back for half a minute", async () => {
		const back = (readyAt: number) =>
			gateOf(disk({ readyAt }), 100_000).ready(dep, { start: false });
		expect(await back(95_000)).toMatchObject({ ok: false });
		expect(await back(70_000)).toEqual({ ok: true, message: null });
		expect(
			await gateOf(disk({ state: "missing", readyAt: null })).ready(dep, {
				start: false,
			}),
		).toEqual({ ok: false, message: "The disk Films is not connected" });
	});

	test.each([
		["ready", null],
		["preparing", null],
		["missing", "The disk Films is not connected"],
		["failed", "The disk Films is not connected"],
		["stopped", "The disk Films is not connected"],
		["read-only", "The disk Films can only be read now"],
		["wrong", "Something else is at the place of the disk Films"],
		[
			"errors",
			"The disk Films had errors and neod cannot read it now. Restart the server. When nothing uses the disk, you can stop using it and use it again instead. If that does not help, copy what can still be read off it in the terminal and look at its Health details: the drive may be broken",
		],
	] as const)(
		"a disk that is %s stops what runs on it: %s",
		async (state, why) => {
			expect(await gateOf(disk({ state })).lost?.(dep)).toBe(why);
		},
	);

	test("a disk that was set up after the stack last ran is another one", async () => {
		expect(await gateOf(disk()).newer?.(dep, 999)).toBe(true);
		expect(await gateOf(disk()).newer?.(dep, 1000)).toBe(false);
		expect(await gateOf(null).newer?.(dep, 0)).toBe(false);
	});

	test("a place without a disk stops what runs there; before the disks are known nothing is stopped", async () => {
		expect(await gateOf(null).lost?.(dep)).toBe(
			"There is no data disk at /srv/disks/disk1",
		);
		const early = createBlockGate(
			() => undefined,
			() => 0,
		);
		expect(await early.lost?.(dep)).toBeNull();
		expect(await early.ready(dep, { start: false })).toMatchObject({
			ok: false,
		});
	});
});

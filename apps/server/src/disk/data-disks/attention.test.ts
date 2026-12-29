import { describe, expect, test } from "vitest";
import { dataDiskAttention, dataDiskKeyAttention } from "./attention.js";
import type { DiskNow } from "./service.js";

// Home's items for data disks: one per disk, and none for a disk that is fine or that the owner took out.

const disk = (over: Partial<DiskNow> = {}): DiskNow => ({
	slot: "disk1",
	name: "Films",
	state: "missing",
	removable: false,
	used: false,
	keyOpen: false,
	readyAt: null,
	...over,
});

describe("data disk items", () => {
	test.each([
		["missing", "data-disk-missing", "The disk Films is missing"],
		["failed", "data-disk-failed", "The disk Films could not be connected"],
		[
			"wrong",
			"data-disk-wrong",
			"Something else is at the place of the disk Films",
		],
		[
			"read-only",
			"data-disk-read-only",
			"The disk Films had errors and can only be read now",
		],
		[
			"errors",
			"data-disk-errors",
			"The disk Films had errors and cannot be used now",
		],
		[
			"not-set-up",
			"data-disk-not-set-up",
			"The disk Films is not set up in this system",
		],
		[
			"unreadable",
			"data-disk-unreadable",
			"The disk Films cannot be looked at",
		],
		[
			"not-finished",
			"data-disk-not-finished",
			"The disk Films was not set up to the end",
		],
	] as const)("a disk that is %s has one", (state, id, title) => {
		expect(dataDiskAttention([disk({ state })], new Map())).toEqual([
			expect.objectContaining({
				id: `${id}:disk1`,
				level: state === "not-finished" ? "warn" : "error",
				title,
				href: "/disk/drives",
			}),
		]);
	});

	test("a disk with errors: what is the matter, what to do, and no word that its files are whole", () => {
		const detail = dataDiskAttention(
			[disk({ state: "errors" })],
			new Map([["disk1", 1]]),
		)[0]?.detail;
		expect(detail).toBe(
			"1 app waits for it. neod cannot read it. Restart the server. When nothing uses the disk, you can stop using it and use it again instead. If that does not help, copy what can still be read off it in the terminal and look at its Health details: the drive may be broken.",
		);
	});

	test("says how many apps wait for it", () => {
		expect(
			dataDiskAttention([disk()], new Map([["disk1", 3]]))[0]?.detail,
		).toBe("3 apps wait for it. Nothing is written elsewhere.");
		expect(
			dataDiskAttention([disk()], new Map([["disk1", 1]]))[0]?.detail,
		).toBe("1 app waits for it. Nothing is written elsewhere.");
		expect(dataDiskAttention([disk()], new Map())[0]?.detail).toBe(
			"Nothing is written elsewhere.",
		);
	});

	test.each(["ready", "preparing", "stopped"] as const)(
		"a disk that is %s has none",
		(state) => {
			expect(
				dataDiskAttention([disk({ state, used: true })], new Map()),
			).toEqual([]);
		},
	);

	test("a removable disk that nothing uses is quiet; one that something uses is not", () => {
		expect(dataDiskAttention([disk({ removable: true })], new Map())).toEqual(
			[],
		);
		expect(
			dataDiskAttention([disk({ removable: true, used: true })], new Map()),
		).toHaveLength(1);
	});
});

test("an encrypted disk whose recovery key nobody has written down has a reminder, whatever its state", () => {
	expect(dataDiskKeyAttention([disk(), disk({ state: "ready" })])).toEqual([]);
	expect(
		dataDiskKeyAttention([
			disk({ state: "ready", keyOpen: true, removable: true }),
		]),
	).toEqual([
		{
			id: "recovery-key:disk1",
			level: "warn",
			title: "Write down the recovery key of the disk Films",
			detail: expect.stringContaining("nobody can open the disk"),
			href: "/disk/drives",
		},
	]);
});

import { AttentionItem } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { boxDiskFullItems, diskFullItems } from "./attention.js";

const GIB = 2 ** 30;
const BOX = "box-00000b02";
const HEARD = Date.UTC(2026, 9, 1, 8, 30);

const items = (used: number, since: number | null = null, mount = "/srv") =>
	boxDiskFullItems({
		box: BOX,
		name: "second-box",
		mounts: [{ mount, usedBytes: used * GIB, totalBytes: 100 * GIB }],
		since,
	});

describe("a file system of a second box that is nearly full", () => {
	test("84 % says nothing, 86 % warns, 96 % is an error", () => {
		expect(items(84)).toEqual([]);
		expect(items(85)).toEqual([]);
		expect(items(86)).toEqual([
			{
				id: `disk-full:${BOX}:/srv`,
				level: "warn",
				title: "/srv on second-box is 86 % full",
				detail:
					"14.0 GiB free of 100.0 GiB. Open Activity > System of second-box.",
				href: `/activity/system?box=${BOX}`,
			},
		]);
		expect(items(96)[0]?.level).toBe("error");
	});

	test("the same mount on both computers is two items", () => {
		const own = diskFullItems([
			{
				mount: "/srv",
				kind: "local",
				usedPercent: 90,
				freeBytes: GIB,
				sizeBytes: 10 * GIB,
			} as never,
		]);
		expect(own[0]?.id).not.toBe(items(90)[0]?.id);
	});

	test("a box that is not heard from keeps what it said last, with when that was", () => {
		expect(items(90, HEARD)[0]?.detail).toBe(
			"10.0 GiB free of 100.0 GiB when second-box was last heard from, 2026-10-01 08:30 UTC.",
		);
	});

	test("a long mount point and a long name still make an item the list takes", () => {
		const [item] = boxDiskFullItems({
			box: BOX,
			name: "n".repeat(40),
			mounts: [
				{ mount: `/${"m".repeat(199)}`, usedBytes: 99, totalBytes: 100 },
			],
			since: HEARD,
		});
		expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("a file system without a size says nothing", () => {
		expect(
			boxDiskFullItems({
				box: BOX,
				name: "second-box",
				mounts: [{ mount: "/proc", usedBytes: 0, totalBytes: 0 }],
				since: null,
			}),
		).toEqual([]);
	});
});

import type { IsoImage } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { imageFor, initialState, smallestDiskGiB } from "./state";

// Where the image of a new machine is taken from when several places hold one of that name.

const image = (over: Partial<IsoImage>): IsoImage => ({
	name: "debian.iso",
	pool: "neo-iso",
	folder: null,
	sizeBytes: 1024,
	kind: "installer",
	addedAt: null,
	usedBy: [],
	...over,
});
const TWO = "box-0a0a0a0a";
const NAS = "neo-nas-0a0b0c0d" as IsoImage["pool"];
const onNas = image({ pool: NAS });
const onTwo = image({ box: TWO });

describe("imageFor", () => {
	it("a machine on this server takes this server's NAS before another box's library", () => {
		expect(imageFor([onTwo, onNas], "debian.iso", "local")).toEqual({
			image: { pool: NAS, volume: "debian.iso" },
		});
	});

	it("this server's library comes before its NAS", () => {
		expect(imageFor([onNas, image({})], "debian.iso", "local")).toEqual({
			image: { pool: "neo-iso", volume: "debian.iso" },
		});
	});

	it("a machine on another box takes that box's own file, else a library, else the NAS", () => {
		expect(imageFor([onNas, onTwo], "debian.iso", TWO)).toEqual({
			image: { pool: "neo-iso", volume: "debian.iso" },
		});
		expect(imageFor([onNas, image({})], "debian.iso", TWO)).toEqual({
			image: { pool: "neo-iso", volume: "debian.iso" },
			from: "local",
		});
		expect(imageFor([onNas], "debian.iso", TWO)).toEqual({
			image: { pool: NAS, volume: "debian.iso" },
			from: "local",
		});
	});
});

describe("smallestDiskGiB", () => {
	const smallest = (gib: number) =>
		smallestDiskGiB(
			{
				...initialState({
					source: "import",
					taken: [],
					isos: [],
					machines: [],
					bridged: true,
					natAvailable: true,
				}),
				image: "big.img",
			},
			[
				image({
					name: "big.img",
					kind: "disk-image",
					virtualBytes: gib * 1024 ** 3,
				}),
			],
		);

	it("goes up in steps, and never over what the server makes", () => {
		expect(smallest(12)).toBe(15);
		expect(smallest(4096)).toBe(4096);
	});
});

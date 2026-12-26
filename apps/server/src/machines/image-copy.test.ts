import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createMockVm, type MockVm } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { type LeftoverNotes, leftoverNotes } from "../jobs/kinds/on-box.js";
import { readLeftovers } from "../jobs/leftovers.js";
import { copyImage, imageSha256 } from "./image-copy.js";

// A library image copied from one box to another: what arrives is read back and compared, a copy that broke off is removed, and
// an image that is there is never written over.

const MIB = 2 ** 20;
const BOX = "box-0a0a0a0a" as const;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-image-copy-"));
	dirs.push(dir);
	return dir;
};

/** Two megabytes of data, an empty stretch, and two more: what a sparse write leaves out is checked too. */
const IMAGE = Buffer.concat([
	Buffer.alloc(2 * MIB, 7),
	Buffer.alloc(12 * MIB),
	Buffer.alloc(2 * MIB, 9),
]);

async function put(vm: MockVm, name: string, data: Buffer): Promise<void> {
	await vm.createVolume("neo-iso", name, data.length, "raw");
	await vm.writeVolume("neo-iso", name, data.length, Readable.from([data]));
}

async function content(vm: MockVm, name: string): Promise<Buffer> {
	const read = await vm.readVolume("neo-iso", name);
	const parts: Buffer[] = [];
	for await (const part of read.stream) parts.push(part as Buffer);
	return Buffer.concat(parts);
}

const names = async (vm: MockVm) =>
	(await vm.volumes("neo-iso")).map((v) => v.name);

async function rig() {
	const source = createMockVm();
	const target = createMockVm();
	await put(source, "debian.iso", IMAGE);
	const dir = tmp();
	const left: LeftoverNotes = leftoverNotes({ dir }, BOX);
	const progress: [number, number][] = [];
	const run = (
		over: Partial<Parameters<typeof copyImage>[0]> = {},
	): ReturnType<typeof copyImage> =>
		copyImage({
			from: { vm: source, label: "neo-host" },
			to: { vm: target, label: "box-2" },
			image: { pool: "neo-iso", volume: "debian.iso" },
			left,
			signal: new AbortController().signal,
			onProgress: (done, total) => progress.push([done, total]),
			...over,
		});
	return { source, target, dir, left, progress, run };
}

describe("copying an image to another box", () => {
	test("the same bytes arrive, with their checksum, and nothing is left to clean up", async () => {
		const r = await rig();

		await expect(r.run()).resolves.toEqual({
			bytes: IMAGE.length,
			sha256: sha(IMAGE),
		});

		expect(sha(await content(r.target, "debian.iso"))).toBe(sha(IMAGE));
		// once to write and once to check
		expect(r.progress.at(-1)).toEqual([2 * IMAGE.length, 2 * IMAGE.length]);
		expect(readLeftovers(r.dir)).toEqual([]);
		// the source was only read
		expect(sha(await content(r.source, "debian.iso"))).toBe(sha(IMAGE));
	});

	test("an image of a NAS share goes into the library of the other box", async () => {
		const r = await rig();
		const share = tmp();
		writeFileSync(join(share, "nas.iso"), IMAGE);
		await r.source.setNasPools([{ pool: "neo-nas", path: share }]);

		await r.run({ image: { pool: "neo-nas", volume: "nas.iso" } });

		expect(sha(await content(r.target, "nas.iso"))).toBe(sha(IMAGE));
	});

	test("a copy that reads back differently is removed", async () => {
		const r = await rig();
		const damaged = {
			...r.target,
			readVolume: async () => ({
				bytes: IMAGE.length,
				stream: Readable.from([Buffer.alloc(IMAGE.length, 1)]),
			}),
		} as MockVm;

		await expect(
			r.run({ to: { vm: damaged, label: "box-2" } }),
		).rejects.toThrow(/checksum/);

		expect(await names(r.target)).not.toContain("debian.iso");
		expect(readLeftovers(r.dir)).toEqual([]);
	});

	test("a source that stops half way leaves no half copy", async () => {
		const r = await rig();
		const broken = {
			...r.source,
			readVolume: async () => {
				const stream = new PassThrough();
				stream.write(IMAGE.subarray(0, 4 * MIB));
				setImmediate(() =>
					stream.destroy(new NeoError("UNAVAILABLE", "the box went away")),
				);
				return { bytes: IMAGE.length, stream };
			},
		} as MockVm;

		await expect(
			r.run({ from: { vm: broken, label: "neo-host" } }),
		).rejects.toThrow("the box went away");

		expect(await names(r.target)).not.toContain("debian.iso");
		expect(readLeftovers(r.dir)).toEqual([]);
	});

	test("a source that ends early is not taken for the whole image", async () => {
		const r = await rig();
		const short = {
			...r.source,
			readVolume: async () => ({
				bytes: IMAGE.length,
				stream: Readable.from([IMAGE.subarray(0, MIB)]),
			}),
		} as MockVm;

		await expect(
			r.run({ from: { vm: short, label: "neo-host" } }),
		).rejects.toThrow(/was copied as/);

		expect(await names(r.target)).not.toContain("debian.iso");
	});

	test("a full target fails the copy and removes what was made", async () => {
		const r = await rig();
		const full = {
			...r.target,
			writeVolume: async () => {
				throw new NeoError("CONFLICT", "There is not enough free space");
			},
		} as MockVm;

		await expect(r.run({ to: { vm: full, label: "box-2" } })).rejects.toThrow(
			"not enough free space",
		);

		expect(await names(r.target)).not.toContain("debian.iso");
		expect(readLeftovers(r.dir)).toEqual([]);
	});

	test("a cancel removes the half copy", async () => {
		const r = await rig();
		const stop = new AbortController();

		await expect(
			r.run({
				signal: stop.signal,
				onProgress: () => stop.abort(new Error("cancelled")),
			}),
		).rejects.toThrow();

		expect(await names(r.target)).not.toContain("debian.iso");
	});

	test("an image of that name on the target is never written over", async () => {
		const r = await rig();
		const other = Buffer.alloc(MIB, 3);
		await put(r.target, "debian.iso", other);

		await expect(r.run()).rejects.toMatchObject({ code: "CONFLICT" });

		expect(sha(await content(r.target, "debian.iso"))).toBe(sha(other));
		expect(readLeftovers(r.dir)).toEqual([]);
	});

	test("a box that is away when the half copy is removed keeps the note", async () => {
		const r = await rig();
		const away = {
			...r.target,
			writeVolume: async () => {
				throw new NeoError("UNAVAILABLE", "box-2 is offline");
			},
			deleteVolume: async () => {
				throw new NeoError("UNAVAILABLE", "box-2 is offline");
			},
		} as MockVm;

		await expect(
			r.run({
				to: { vm: away, label: "box-2" },
				awayWait: { maxMs: 0, pollMs: 0, sleep: async () => {} },
			}),
		).rejects.toThrow("box-2 is offline");

		expect(readLeftovers(r.dir)).toMatchObject([
			{ box: BOX, kind: "volume", pool: "neo-iso", name: "debian.iso" },
		]);
	});

	test("an image can be summed where it lies", async () => {
		const r = await rig();

		await expect(
			imageSha256(
				{ vm: r.source, label: "neo-host" },
				{ pool: "neo-iso", volume: "debian.iso" },
				new AbortController().signal,
			),
		).resolves.toEqual({ bytes: IMAGE.length, sha256: sha(IMAGE) });
	});
});

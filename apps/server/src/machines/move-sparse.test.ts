import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { createMockVm } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	SPARSE_BLOCK,
	SPARSE_MAX_RUN,
	SPARSE_MIN_HOLE,
	writeSparse,
} from "./move-sparse.js";

// The copy of a disk leaves out the empty parts: long runs of zeros are holes and are never sent; short gaps go with the data.

const MIB = 2 ** 20;

async function setup(capacity: number) {
	const vm = createMockVm();
	await vm.createVolume("neo-vms", "d.img", capacity, "raw");
	const calls: { bytes: number; offset: number | undefined }[] = [];
	const real = vm.writeVolume.bind(vm);
	vm.writeVolume = async (pool, name, bytes, source, opts) => {
		calls.push({ bytes, offset: opts?.offset });
		return real(pool, name, bytes, source, opts);
	};
	const read = async () => {
		const out = await vm.readVolume("neo-vms", "d.img");
		const parts: Buffer[] = [];
		for await (const c of out.stream) parts.push(c as Buffer);
		return Buffer.concat(parts);
	};
	return { vm, calls, read };
}

const chunks = (data: Buffer, size = 70_000): Buffer[] => {
	const out: Buffer[] = [];
	for (let i = 0; i < data.length; i += size)
		out.push(data.subarray(i, i + size));
	return out;
};

describe("the copy of a disk leaves out what is empty", () => {
	test("a disk that is data, a long hole and data again goes in two pieces, and the volume holds the same bytes", async () => {
		const data = Buffer.concat([
			randomBytes(3 * MIB + 5),
			Buffer.alloc(20 * MIB),
			randomBytes(2 * MIB),
		]);
		const t = await setup(data.length);
		const result = await writeSparse(
			t.vm,
			"neo-vms",
			"d.img",
			Readable.from(chunks(data)),
		);
		expect(result.bytes).toBe(data.length);
		// the hole is not sent: what was written is the data on both sides of it
		expect(result.written).toBeLessThan(data.length - 15 * MIB);
		expect(t.calls).toHaveLength(2);
		expect(t.calls[0]?.offset).toBe(0);
		expect(t.calls[1]?.offset).toBeGreaterThanOrEqual(20 * MIB);
		expect((await t.read()).equals(data)).toBe(true);
	});

	test("a gap shorter than a hole is written with the data, and the end of the disk that is empty is left out", async () => {
		const data = Buffer.concat([
			randomBytes(MIB),
			Buffer.alloc(SPARSE_MIN_HOLE - SPARSE_BLOCK),
			randomBytes(MIB),
			Buffer.alloc(30 * MIB),
		]);
		const t = await setup(data.length);
		await writeSparse(t.vm, "neo-vms", "d.img", Readable.from(chunks(data)));
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0]).toEqual({
			offset: 0,
			bytes: 2 * MIB + SPARSE_MIN_HOLE - SPARSE_BLOCK,
		});
		expect((await t.read()).equals(data)).toBe(true);
	});

	test("a disk of zeros writes nothing at all", async () => {
		const data = Buffer.alloc(40 * MIB);
		const t = await setup(data.length);
		const result = await writeSparse(
			t.vm,
			"neo-vms",
			"d.img",
			Readable.from(chunks(data)),
		);
		expect(result).toEqual({ bytes: data.length, written: 0, pieces: 0 });
		expect(t.calls).toEqual([]);
		expect((await t.read()).equals(data)).toBe(true);
	});

	test("a disk with a last block that is not whole, and a piece that is larger than the most held, are written whole", async () => {
		const data = randomBytes(SPARSE_MAX_RUN + 3 * MIB + 17);
		const t = await setup(data.length);
		await writeSparse(
			t.vm,
			"neo-vms",
			"d.img",
			Readable.from(chunks(data, MIB)),
		);
		expect(t.calls.length).toBeGreaterThanOrEqual(2);
		expect(t.calls.reduce((s, c) => s + c.bytes, 0)).toBe(data.length);
		expect((await t.read()).equals(data)).toBe(true);
	});

	test("a write that fails ends the copy with its error", async () => {
		const data = randomBytes(3 * MIB);
		const t = await setup(data.length);
		t.vm.writeVolume = async () => {
			throw new Error("the link broke");
		};
		await expect(
			writeSparse(t.vm, "neo-vms", "d.img", Readable.from(chunks(data))),
		).rejects.toThrow("the link broke");
	});

	test("a stopped copy writes no more", async () => {
		const data = randomBytes(4 * MIB);
		const t = await setup(data.length);
		const stop = new AbortController();
		stop.abort(new Error("stopped"));
		await expect(
			writeSparse(t.vm, "neo-vms", "d.img", Readable.from(chunks(data)), {
				signal: stop.signal,
			}),
		).rejects.toThrow("stopped");
		expect(t.calls).toEqual([]);
	});
});

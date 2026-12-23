import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeSparse } from "./stream-io.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-sparse-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const MIB = 2 ** 20;
/** What the file takes on the disk, in bytes (blocks of 512). */
const onDisk = (path: string) => statSync(path).blocks * 512;

describe("writeSparse (a disk of the box comes to box 1 as sparse as it is there, review I-3)", () => {
	test("a stream of zeros is a file of that length that takes next to nothing", async () => {
		const path = join(dir, "zeros.img");
		await writeSparse(Readable.from([Buffer.alloc(8 * MIB)]), path);
		expect(statSync(path).size).toBe(8 * MIB);
		expect(onDisk(path)).toBeLessThan(MIB);
	});

	test("data in the middle and at the start is written where it belongs, zeros around it are holes, the end is a hole too", async () => {
		const path = join(dir, "mixed.img");
		const whole = Buffer.alloc(8 * MIB);
		whole.write("HEAD-OF-THE-DISK", 0);
		whole.write("SOMEWHERE-IN-THE-MIDDLE", 3 * MIB + 17);
		const chunks = [];
		// chunks that do not line up with blocks
		for (let at = 0; at < whole.length; at += 1_000_003)
			chunks.push(whole.subarray(at, Math.min(whole.length, at + 1_000_003)));
		await writeSparse(Readable.from(chunks), path);
		expect(statSync(path).size).toBe(8 * MIB);
		expect(readFileSync(path).equals(whole)).toBe(true);
		// (macOS fills the file up to a second extent: the holes are asserted where the hosts run, on Linux)
		if (process.platform === "linux") expect(onDisk(path)).toBeLessThan(MIB);
	});

	test("a full stream is written whole", async () => {
		const path = join(dir, "full.img");
		const whole = Buffer.alloc(3 * MIB + 123, 7);
		await writeSparse(Readable.from([whole]), path);
		expect(readFileSync(path).equals(whole)).toBe(true);
	});

	test("an empty stream is an empty file", async () => {
		const path = join(dir, "empty.img");
		await writeSparse(Readable.from([]), path);
		expect(statSync(path).size).toBe(0);
	});
});

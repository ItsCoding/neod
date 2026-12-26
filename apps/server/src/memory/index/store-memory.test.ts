import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Piece } from "./store.js";
import { describeStore } from "./store-contract.js";
import { plainStore } from "./store-memory.js";

describeStore(plainStore);

const piece: Piece = {
	session: "s1",
	number: 1,
	part: 0,
	project: "p1",
	device: "d1",
	kind: "message",
	at: 100,
	lang: "en",
	text: "Zebrakennwortq7x",
	meaning: true,
};

describe("the plain store's files", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "neo-index-"));
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const file = () => join(dir, "store.json");

	it("are its owner's alone", async () => {
		const store = await plainStore.open(join(dir, "one"), 4);
		await store.add([piece]);
		expect((await stat(join(dir, "one"))).mode & 0o777).toBe(0o700);
		expect((await stat(join(dir, "one", "store.json"))).mode & 0o777).toBe(
			0o600,
		);
		await store.close();
	});

	it("are refused when damaged, without a word of what they hold", async () => {
		await writeFile(file(), '{"dims":4,"pieces":[{"text":"Zebrakennwortq7x');
		const error = await plainStore.open(dir, 4).catch((e: Error) => e);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).stack)).not.toContain("Zebra");
		expect((error as Error).cause).toBeUndefined();
	});

	it("are refused for vectors of another length", async () => {
		const store = await plainStore.open(dir, 4);
		await store.add([piece]);
		await expect(
			store.setVectors([{ ...piece, vector: new Float32Array(8) }]),
		).rejects.toThrow();
		await store.close();
		await expect(plainStore.open(dir, 8)).rejects.toThrow();
	});

	it("say when a removal could not be written, and the next one writes it", async () => {
		const store = await plainStore.open(dir, 4);
		await store.add([piece]);
		// a folder in the way of the new file: it cannot be written
		await mkdir(`${file()}.tmp`);
		await expect(store.removeSessions("p1", ["s1"])).rejects.toThrow();
		expect(
			await store.searchWords([piece.text], { projects: null }, 5),
		).toEqual([]);
		await expect(store.removeSessions("p1", ["s1"])).rejects.toThrow();
		await rm(`${file()}.tmp`, { recursive: true });
		await store.removeSessions("p1", ["s1"]);
		expect(await readFile(file(), "utf8")).not.toContain("Zebra");
		await store.close();
	});

	it("keep nothing of an addition that could not be written", async () => {
		const store = await plainStore.open(dir, 4);
		await mkdir(`${file()}.tmp`);
		await expect(store.add([piece])).rejects.toThrow();
		expect((await store.counts()).pieces).toBe(0);
		await store.close();
	});
});

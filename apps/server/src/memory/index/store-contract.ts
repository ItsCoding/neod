import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IndexStore, Piece, PieceFilter, StoreKind } from "./store.js";

// What every store of the search index has to do. A store's own test file calls `describeStore` with it.

const DIMS = 8;
const ALL: PieceFilter = { projects: null };

const piece = (more: Partial<Piece> = {}): Piece => ({
	session: "s1",
	number: 1,
	part: 0,
	project: "p1",
	device: "d1",
	kind: "message",
	at: 100,
	lang: "en",
	text: "the service does not start",
	meaning: true,
	...more,
});

/** The unit vector along `axis`, tilted a little towards the next one by `tilt`. */
function vector(axis: number, tilt = 0): Float32Array {
	const values = new Float32Array(DIMS);
	values[axis] = Math.cos(tilt);
	values[(axis + 1) % DIMS] = Math.sin(tilt);
	return values;
}

const keyOf = ({ session, number, part }: Piece | Omit<Piece, "text">) =>
	`${session}/${number}/${part}`;

/** True when a file below `dir` holds the bytes of the marker, as written or in lower case. */
async function holds(dir: string, marker: string): Promise<boolean> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const bytes = await readFile(join(entry.parentPath, entry.name));
		if (bytes.includes(marker) || bytes.includes(marker.toLowerCase()))
			return true;
	}
	return false;
}

export function describeStore(kind: StoreKind) {
	describe(`the ${kind.name} store`, () => {
		let dir: string;
		let store: IndexStore;

		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), "neo-index-"));
			store = await kind.open(dir, DIMS);
		});
		afterEach(async () => {
			await store.close();
			await rm(dir, { recursive: true, force: true });
		});

		const found = async (words: string[], filter = ALL, k = 10) =>
			(await store.searchWords(words, filter, k)).map(keyOf).sort();
		const near = async (axis: number, filter = ALL, k = 10) =>
			(await store.searchMeaning(vector(axis), filter, k)).map(keyOf);

		it("finds by a word, and not without one", async () => {
			await store.add([
				piece(),
				piece({ number: 2, text: "the disk is full" }),
			]);
			const hits = await store.searchWords(["disk"], ALL, 10);
			expect(hits.map(keyOf)).toEqual(["s1/2/0"]);
			expect(hits[0]).toMatchObject(
				piece({ number: 2, text: "the disk is full" }),
			);
			expect(await found([])).toEqual([]);
			expect(await found(["absent"])).toEqual([]);
		});

		it("finds the nearest vector first", async () => {
			await store.add([1, 2, 3].map((number) => piece({ number })));
			await store.setVectors([
				{ session: "s1", number: 1, part: 0, vector: vector(3) },
				{ session: "s1", number: 2, part: 0, vector: vector(0, 0.5) },
				{ session: "s1", number: 3, part: 0, vector: vector(0, 0.1) },
			]);
			expect(await near(0)).toEqual(["s1/3/0", "s1/2/0", "s1/1/0"]);
			expect(await near(0, ALL, 2)).toEqual(["s1/3/0", "s1/2/0"]);
			const hits = await store.searchMeaning(vector(0), ALL, 3);
			expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? Number.NaN);
		});

		it("finds a fact's piece and filters it by its kind", async () => {
			await store.add([
				piece({ session: "fact_f1", project: "_facts", kind: "fact" }),
				piece(),
			]);
			expect(await found(["service"], { projects: ["_facts"] })).toEqual([
				"fact_f1/1/0",
			]);
			expect(await found(["service"], { ...ALL, kind: "fact" })).toEqual([
				"fact_f1/1/0",
			]);
		});

		it("holds a filter for words and for meaning", async () => {
			const pieces = [
				piece({ session: "a" }),
				piece({ session: "b", project: "p2" }),
				piece({ session: "c", device: "d2" }),
				piece({ session: "d", at: 50 }),
				piece({ session: "e", at: 200 }),
				piece({ session: "f", kind: "command" }),
			];
			await store.add(pieces);
			await store.setVectors(pieces.map((p) => ({ ...p, vector: vector(0) })));
			const cases: [Omit<PieceFilter, "projects">, string[] | null, string][] =
				[
					[{}, ["p1"], "acdef"],
					[{}, ["p2"], "b"],
					[{}, ["p1", "p2"], "abcdef"],
					[{ device: "d2" }, null, "c"],
					[{ since: 100 }, null, "abcef"],
					[{ until: 100 }, null, "abcdf"],
					[{ since: 100, until: 100 }, null, "abcf"],
					[{ kind: "command" }, null, "f"],
					[{ since: 100, until: 150, kind: "message" }, ["p1"], "ac"],
				];
			for (const [more, projects, sessions] of cases) {
				const filter = { projects, ...more };
				const want = [...sessions].map((session) => `${session}/1/0`);
				expect(await found(["service"], filter), sessions).toEqual(want);
				expect((await near(0, filter)).sort(), sessions).toEqual(want);
			}
		});

		it("finds nothing when no project is in scope", async () => {
			await store.add([piece()]);
			await store.setVectors([{ ...piece(), vector: vector(0) }]);
			expect(await found(["service"], { projects: [] })).toEqual([]);
			expect(await near(0, { projects: [] })).toEqual([]);
		});

		it("keeps one piece when the same key is added again, without its vector", async () => {
			await store.add([piece()]);
			await store.setVectors([{ ...piece(), vector: vector(0) }]);
			await store.add([piece({ text: "another wording" })]);
			expect(await found(["service"])).toEqual([]);
			expect(await found(["wording"])).toEqual(["s1/1/0"]);
			expect(await near(0)).toEqual([]);
			expect(await store.counts()).toEqual({
				pieces: 1,
				meaning: 1,
				unembedded: 1,
			});
		});

		it("lists what is not embedded newest first, and never a piece without meaning", async () => {
			await store.add([
				piece({ session: "old", at: 1 }),
				piece({ session: "new", at: 3 }),
				piece({ session: "words-only", at: 4, meaning: false }),
				piece({ session: "mid", at: 2 }),
			]);
			const waiting = await store.unembedded(10);
			expect(waiting.map((w) => w.session)).toEqual(["new", "mid", "old"]);
			expect(waiting[0]?.text).toBe("the service does not start");
			expect(await store.unembedded(1)).toHaveLength(1);
			await store.setVectors([
				{ session: "new", number: 1, part: 0, vector: vector(0) },
			]);
			expect((await store.unembedded(10)).map((w) => w.session)).toEqual([
				"mid",
				"old",
			]);
			expect(await store.counts()).toEqual({
				pieces: 4,
				meaning: 3,
				unembedded: 2,
			});
		});

		it("has a removed session in no search and, when plain, in no byte of the folder", async () => {
			const marker = "Zebrakennwortq7x";
			await store.add([
				piece({ session: "gone", text: `the word ${marker} here` }),
				piece({ session: "gone", number: 2, text: `${marker} again` }),
				piece({ session: "stays" }),
			]);
			await store.setVectors([
				{ session: "gone", number: 1, part: 0, vector: vector(0) },
			]);
			if (kind.plainText) expect(await holds(dir, marker)).toBe(true);
			await store.removeSessions("p1", ["gone"]);
			expect(await found([marker])).toEqual([]);
			expect(await near(0)).toEqual([]);
			expect((await store.unembedded(10)).map((w) => w.session)).toEqual([
				"stays",
			]);
			expect(await found(["service"])).toEqual(["stays/1/0"]);
			if (kind.plainText) expect(await holds(dir, marker)).toBe(false);
		});

		it("leaves the other projects when one is removed", async () => {
			const marker = "Okapikennwortq7x";
			await store.add([
				piece({ session: "a", project: "gone", text: `service ${marker}` }),
				piece({ session: "b" }),
			]);
			if (kind.plainText) expect(await holds(dir, marker)).toBe(true);
			await store.removeProject("gone");
			expect(await found(["service"])).toEqual(["b/1/0"]);
			expect((await store.counts()).pieces).toBe(1);
			if (kind.plainText) expect(await holds(dir, marker)).toBe(false);
		});

		it("does not mind removing what is not there", async () => {
			await store.removeSessions("p1", ["nobody"]);
			await store.removeProject("nothing");
			await store.add([piece()]);
			await store.removeSessions("p1", []);
			await store.removeSessions("nothing", ["nobody"]);
			await store.removeProject("nothing");
			expect((await store.counts()).pieces).toBe(1);
		});

		it("does not bring a removed piece back with a late vector", async () => {
			await store.add([piece()]);
			await store.removeSessions("p1", ["s1"]);
			await store.setVectors([{ ...piece(), vector: vector(0) }]);
			expect(await near(0)).toEqual([]);
			expect((await store.counts()).pieces).toBe(0);
		});

		it("survives close and open", async () => {
			await store.add([piece(), piece({ number: 2 })]);
			await store.setVectors([{ ...piece(), vector: vector(0) }]);
			await store.close();
			store = await kind.open(dir, DIMS);
			expect(await found(["service"])).toEqual(["s1/1/0", "s1/2/0"]);
			expect(await near(0)).toEqual(["s1/1/0"]);
			expect(await store.counts()).toEqual({
				pieces: 2,
				meaning: 2,
				unembedded: 1,
			});
		});

		it("takes words with quotes, *, NEAR and - for words", async () => {
			await store.add([
				piece({ text: "the server is near the re-read limit" }),
				piece({ number: 2, text: "nothing alike" }),
			]);
			expect(await found(["NEAR"])).toEqual(["s1/1/0"]);
			expect(await found(['"near'])).toEqual(["s1/1/0"]);
			expect(await found(["re-read"])).toEqual(["s1/1/0"]);
			expect(await found(["limit*"])).toEqual(["s1/1/0"]);
			for (const word of ['"', "*", "-", ")", '") OR text:*', "text:"])
				expect(await found([word]), word).toEqual([]);
		});
	});
}

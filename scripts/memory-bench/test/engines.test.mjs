// Every engine with 500 pieces. Needs the image (the packages and qdrant): `run.sh test-engines`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { open as openLancedb } from "../engines/lancedb.mjs";
import { open as openQdrant } from "../engines/qdrant.mjs";
import { open as openSqlitePerProject } from "../engines/sqlite-per-project.mjs";
import { open as openSqliteVec } from "../engines/sqlite-vec.mjs";
import { open as openVec1PerProject } from "../engines/vec1-per-project.mjs";
import { open as openZvecPerProject } from "../engines/zvec-per-project.mjs";
import { findInFiles, memoryOf } from "../lib/measure.mjs";
import {
	DIMS,
	MARKER,
	pieceOf,
	pieces,
	secretOf,
	vectorOf,
} from "./made-up.mjs";

const ENGINES = {
	lancedb: (dir) => openLancedb(dir, DIMS),
	qdrant: (dir) => openQdrant(dir, DIMS),
	"sqlite-vec exact": (dir) => openSqliteVec(dir, DIMS),
	"sqlite-vec 1 bit": (dir) => openSqliteVec(dir, DIMS, { form: "bit" }),
	"sqlite-per-project": (dir) => openSqlitePerProject(dir, DIMS),
	"vec1-per-project": (dir) => openVec1PerProject(dir, DIMS),
	"zvec-per-project": (dir) => openZvecPerProject(dir, DIMS),
};

const AWKWARD = [
	'"',
	'say "unclosed',
	"-",
	"*",
	"-word",
	"word*",
	"C++",
	"ERR_X:42",
	"a AND (b OR",
	"NEAR(a b)",
	"col:value",
	"'; drop table pieces; --",
	"     ",
	"",
	"x".repeat(10_000),
	Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" "),
	"stream ".repeat(1500),
];

const ids = (hits) => hits.map((hit) => hit.id);
const inProject = (name) => (hit) => pieceOf(hit.id).project === name;

const wellFormed = (hits, k) => {
	assert.ok(Array.isArray(hits));
	assert.ok(hits.length <= k);
	for (const hit of hits) {
		assert.equal(typeof hit.id, "number");
		assert.equal(typeof hit.score, "number");
	}
};

// More rows than a database hands out in one batch, as in any real deletion.
describe("deleting from more rows than one batch holds", () => {
	for (const [name, openIn] of Object.entries(ENGINES))
		test(name, async () => {
			const dir = mkdtempSync(join(tmpdir(), "engine-large-"));
			const engine = await openIn(dir);
			try {
				const all = pieces(3000);
				for (let at = 0; at < all.length; at += 1000)
					await engine.insert(all.slice(at, at + 1000));
				await engine.buildIndex();
				await engine.deleteProject("gone");
				await engine.compact();
				assert.equal((await engine.proof()).deletedRowsLeft, 0);
				assert.equal((await engine.info()).rows, 2940);
				assert.equal(
					(await engine.searchVector(vectorOf(2999), 1))[0].id,
					2999,
				);
			} finally {
				await engine.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
});

for (const [name, openIn] of Object.entries(ENGINES)) {
	describe(name, () => {
		let dir;
		let engine;
		before(async () => {
			dir = mkdtempSync(join(tmpdir(), "engine-"));
			engine = await openIn(dir);
			const all = pieces();
			// The marker is one more piece of the project that gets deleted.
			all.push({
				...pieceOf(7),
				id: 500,
				text: `before ${MARKER} after`,
				vector: vectorOf(500),
			});
			for (let at = 0; at < all.length; at += 100)
				await engine.insert(all.slice(at, at + 100));
			await engine.buildIndex();
		});
		after(async () => {
			await engine?.close();
			rmSync(dir, { recursive: true, force: true });
		});

		test("says which processes and files are its own", () => {
			assert.ok(engine.pids().length >= 1);
			assert.ok(!engine.pids().includes(process.pid));
			assert.ok(memoryOf(engine.pids()).pss > 1 << 20);
			assert.deepEqual(engine.diskPaths(), [dir]);
		});

		test("meaning: a piece's own vector finds it first", async () => {
			for (const id of [10, 250, 499]) {
				const hits = await engine.searchVector(vectorOf(id), 10);
				wellFormed(hits, 10);
				assert.equal(hits.length, 10);
				assert.equal(hits[0].id, id);
				assert.ok(hits[0].score >= hits[1].score);
			}
		});

		test("a small project gives 10 results of its own, every way", async () => {
			const filter = { project: "small" };
			for (const hits of [
				await engine.searchVector(vectorOf(1), 10, filter),
				await engine.searchText("common", 10, filter),
				await engine.searchHybrid("common", vectorOf(1), 10, filter),
			]) {
				wellFormed(hits, 10);
				assert.equal(hits.length, 10);
				assert.ok(hits.every(inProject("small")), `${ids(hits)}`);
			}
		});

		test("filters by project, time and kind together", async () => {
			const since = pieceOf(300).time;
			const filter = { project: "main", since, kind: "code" };
			const hits = await engine.searchVector(vectorOf(2), 10, filter);
			assert.ok(hits.length > 0);
			for (const hit of [
				...hits,
				...(await engine.searchText("common", 10, filter)),
			]) {
				const piece = pieceOf(hit.id);
				assert.equal(piece.project, "main");
				assert.equal(piece.kind, "code");
				assert.ok(piece.time >= since);
			}
		});

		test("words: finds the piece that has the word", async () => {
			assert.deepEqual(
				ids(await engine.searchText("unique123word", 10)),
				[123],
			);
			assert.deepEqual(
				await engine.searchText("unique123word", 10, { project: "small" }),
				[],
			);
		});

		test("both: a piece that both searches find comes first", async () => {
			const hits = await engine.searchHybrid("unique40word", vectorOf(40), 10);
			wellFormed(hits, 10);
			assert.equal(hits[0].id, 40);
		});

		test("awkward search texts give results or an empty list", async () => {
			for (const text of AWKWARD) {
				const said = text.slice(0, 30);
				wellFormed(await engine.searchText(text, 10), 10);
				wellFormed(await engine.searchHybrid(text, vectorOf(3), 10), 10);
				wellFormed(await engine.searchText(text, 10, { project: "small" }), 10);
				assert.ok(said !== undefined);
			}
		});

		test("finds pieces added after the index was built", async () => {
			const added = {
				...pieceOf(1),
				id: 900,
				project: "late",
				text: "latecomerword",
				vector: vectorOf(900),
			};
			await engine.insert([added]);
			assert.equal((await engine.searchVector(vectorOf(900), 1))[0].id, 900);
			assert.deepEqual(
				ids(await engine.searchText("latecomerword", 10)),
				[900],
			);
		});

		test("still finds everything after being opened again", async () => {
			await engine.close();
			engine = await openIn(dir);
			assert.equal((await engine.searchVector(vectorOf(20), 1))[0].id, 20);
			assert.deepEqual(ids(await engine.searchText("unique20word", 10)), [20]);
		});

		test("builds its indexes again", async () => {
			await engine.rebuild();
			assert.equal((await engine.searchVector(vectorOf(30), 1))[0].id, 30);
			assert.deepEqual(ids(await engine.searchText("unique30word", 10)), [30]);
		});

		test("deleting a project removes its text from the files", async (t) => {
			const needles = [
				MARKER,
				MARKER.toLowerCase(),
				// A word list kept with shared beginnings cut off still holds the end.
				MARKER.toLowerCase().slice(9),
				secretOf(57),
				"quibblewick",
			].map((needle) => Buffer.from(needle));
			const found = () => findInFiles(engine.diskPaths(), needles);
			const seen = found().filter((files) => files.length).length;
			t.diagnostic(
				`needles seen in the files before: ${seen}/${needles.length}`,
			);
			// A plain search proves something only where it sees the text before. LanceDB stores it compressed.
			if (name !== "lancedb") assert.ok(seen >= 3, `only ${seen} seen`);

			await engine.deleteProject("gone");
			await engine.compact();

			assert.deepEqual(
				await engine.searchVector(vectorOf(500), 10, { project: "gone" }),
				[],
			);
			assert.deepEqual(await engine.searchText(MARKER, 10), []);
			assert.deepEqual(await engine.searchText(secretOf(57), 10), []);
			assert.deepEqual(
				found(),
				needles.map(() => []),
			);
			const proof = await engine.proof();
			t.diagnostic(`proof: ${JSON.stringify(proof)}`);
			assert.equal(proof.deletedRowsLeft, 0);
			const vector = Buffer.from(vectorOf(500).buffer);
			t.diagnostic(
				`files with the marker's vector: ${findInFiles(engine.diskPaths(), [vector])[0].length}`,
			);
			// The other pieces are still there, and can still be found.
			assert.equal((await engine.searchVector(vectorOf(20), 1))[0].id, 20);
			assert.deepEqual(ids(await engine.searchText("unique20word", 10)), [20]);
		});
	});
}

// The engines whose words are FTS5's: very common words are left out, and the untouched way stays.
const FTS5 = {
	"sqlite-vec": (dir, options) => openSqliteVec(dir, DIMS, options),
	"sqlite-per-project": (dir, options) =>
		openSqlitePerProject(dir, DIMS, options),
	"vec1-per-project": (dir, options) => openVec1PerProject(dir, DIMS, options),
};

describe("leaving out very common words", () => {
	// "common" is in every one of the 500 pieces.
	const prune = { share: 0.5, minDocs: 0 };
	for (const [name, openIn] of Object.entries(FTS5))
		test(name, async () => {
			const dir = mkdtempSync(join(tmpdir(), "engine-words-"));
			const engine = await openIn(dir, { prune });
			try {
				await engine.insert(pieces());
				await engine.buildIndex();
				const text = "common unique123word";
				assert.deepEqual(ids(await engine.searchText(text, 10)), [123]);
				const plain = await engine.searchText(text, 10, undefined, {
					way: "plain",
				});
				assert.equal(plain.length, 10);
				assert.equal(plain[0].id, 123);
				// Alone, it is searched: something is better than nothing.
				assert.equal((await engine.searchText("common", 10)).length, 10);
				assert.deepEqual(await engine.searchText("nowhereword", 10), []);
				assert.equal(
					(await engine.searchHybrid(text, vectorOf(40), 10)).length,
					10,
				);
				assert.ok((await engine.info()).wordWays.includes("plain"));
				// Counts follow the pieces: without its project, a word is found nowhere.
				assert.equal(
					(await engine.searchText("harbours57 common", 10))[0].id,
					57,
				);
				await engine.deleteProject("gone");
				assert.deepEqual(await engine.searchText("harbours57", 10), []);
			} finally {
				await engine.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
});

describe("common words still count in the order", () => {
	// Of 20 pieces, 2 have "zebra" and 8 "apple": "apple" picks no piece, but the zebra with apples comes first.
	const text = (i) => {
		if (i === 0) return "zebra stone stone stone";
		if (i === 1) return "zebra apple apple apple";
		return i < 9 ? `apple garden${i} window copper` : `signal${i} volume`;
	};
	const stripes = () =>
		Array.from({ length: 20 }, (_, i) => ({
			...pieceOf(i),
			project: "main",
			text: text(i),
		}));
	for (const [name, openIn] of Object.entries(FTS5))
		test(name, async () => {
			const dir = mkdtempSync(join(tmpdir(), "engine-zebra-"));
			const engine = await openIn(dir, {
				prune: { share: 0.2, minDocs: 0 },
			});
			try {
				await engine.insert(stripes());
				await engine.buildIndex();
				assert.deepEqual(
					ids(await engine.searchText("apple zebra", 10)),
					[1, 0],
				);
				const plain = await engine.searchText("apple zebra", 10, undefined, {
					way: "plain",
				});
				assert.equal(plain.length, 9);
				assert.equal(plain[0].id, 1);
			} finally {
				await engine.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
});

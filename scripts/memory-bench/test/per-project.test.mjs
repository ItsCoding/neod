// What only the engines with one database per project do. Needs the image: `run.sh test-engines`.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { open as openSqlitePerProject } from "../engines/sqlite-per-project.mjs";
import { open as openSqliteVec } from "../engines/sqlite-vec.mjs";
import { open as openVec1PerProject } from "../engines/vec1-per-project.mjs";
import { open as openZvecPerProject } from "../engines/zvec-per-project.mjs";
import { DIMS, vectorOf } from "./made-up.mjs";

// `file` names what an engine makes for a project, of which `files` are one project's while it is open.
const SQLITE_FILE = /^p-[0-9a-f]{32}\.db(-wal|-shm)?$/;
const ENGINES = {
	"sqlite-per-project": {
		open: (dir, options) => openSqlitePerProject(dir, DIMS, options),
		file: SQLITE_FILE,
		files: 3,
		// The words are FTS5's: they can be ranked with the counts of all files.
		fts5: true,
	},
	"vec1-per-project": {
		open: (dir, options) => openVec1PerProject(dir, DIMS, options),
		file: SQLITE_FILE,
		files: 3,
		fts5: true,
	},
	// A collection is a folder.
	"zvec-per-project": {
		open: (dir, options) => openZvecPerProject(dir, DIMS, options),
		file: /^p-[0-9a-f]{32}$/,
		files: 1,
		fts5: false,
	},
};

const piece = (id, project, text, more = {}) => ({
	id,
	project,
	kind: "code",
	time: 1_700_000_000_000 + id,
	text,
	vector: vectorOf(id),
	...more,
});
const ids = (hits) => hits.map((hit) => hit.id);

/** Opens engines in folders of their own, closes and removes them after `work`. */
const within = async (openers, work) => {
	const opened = [];
	try {
		for (const open of openers) {
			const dir = mkdtempSync(join(tmpdir(), "per-project-"));
			opened.push({ dir, engine: await open(dir) });
		}
		await work(...opened);
	} finally {
		for (const { dir, engine } of opened) {
			await engine.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
};

/** 8 projects of 25 pieces, each piece with a word of its own and one of its project. */
const PROJECTS = 8;
const many = () =>
	Array.from({ length: 200 }, (_, id) =>
		piece(
			id,
			`project-${id % PROJECTS}`,
			`unique${id}word only${id % PROJECTS}here text`,
		),
	);

for (const [
	name,
	{ open: openIn, file: named, files: each, fts5 },
] of Object.entries(ENGINES)) {
	describe(name, () => {
		test("has one database per project, whatever the project is called", () =>
			within([openIn], async ({ dir, engine }) => {
				const names = ["a/b", "../up", "Ünï code", "x".repeat(300), ""];
				await engine.insert(
					names.map((project, id) => piece(id, project, `word${id} shared`)),
				);
				await engine.buildIndex();
				const all = readdirSync(dir);
				for (const file of all) assert.match(file, named);
				assert.equal(
					all.filter((file) => !file.endsWith("-wal") && !file.endsWith("-shm"))
						.length,
					names.length,
				);
				for (const [id, project] of names.entries())
					assert.deepEqual(
						ids(await engine.searchText("shared", 10, { project })),
						[id],
					);
				assert.equal((await engine.searchText("shared", 10)).length, 5);
			}));

		test("keeps only so many files open, and finds everything", () =>
			within(
				[(dir) => openIn(dir, { maxOpen: 3 })],
				async ({ engine, dir }) => {
					await engine.insert(many());
					await engine.buildIndex();
					for (const id of [0, 57, 199]) {
						assert.equal(
							(await engine.searchVector(vectorOf(id), 5))[0].id,
							id,
						);
						assert.deepEqual(
							ids(await engine.searchText(`unique${id}word`, 5)),
							[id],
						);
					}
					assert.equal(
						(
							await engine.searchVector(vectorOf(1), 10, {
								project: "project-7",
							})
						).length,
						10,
					);
					assert.deepEqual(
						await engine.searchVector(vectorOf(1), 10, { project: "no such" }),
						[],
					);
					const info = await engine.info();
					assert.equal(info.rows, 200);
					assert.equal(info.projects, PROJECTS);
					assert.ok(info.open <= 3, `${info.open} open`);
					// Three open, with their logs: nothing of the other five.
					assert.ok(readdirSync(dir).length <= PROJECTS + (each - 1) * 3);
				},
			));

		test("deletes a project by removing its files, and only those", () =>
			within([openIn], async ({ dir, engine }) => {
				await engine.insert(many());
				const files = () => readdirSync(dir).sort();
				const before = files();
				// Written and still open: with SQLite the database, its log and the log's index.
				assert.equal(before.length, PROJECTS * each);
				await engine.deleteProject("project-3");
				await engine.compact();
				const left = files();
				assert.equal(left.length, (PROJECTS - 1) * each);
				assert.ok(left.every((file) => before.includes(file)));
				assert.equal((await engine.proof()).deletedRowsLeft, 0);
				assert.equal((await engine.proof()).projectFilesLeft, 0);
				assert.equal((await engine.info()).rows, 175);
				assert.deepEqual(await engine.searchText("only3here", 10), []);
				assert.deepEqual(
					await engine.searchVector(vectorOf(3), 10, { project: "project-3" }),
					[],
				);
				// A project of the same name starts empty.
				await engine.insert([piece(900, "project-3", "again only3here")]);
				assert.deepEqual(ids(await engine.searchText("only3here", 10)), [900]);
				await engine.deleteProject("never was");
			}));

		test("meaning across projects is that of one common index", () =>
			within(
				[openIn, (dir) => openSqliteVec(dir, DIMS)],
				async ({ engine }, { engine: common }) => {
					for (const one of [engine, common]) {
						await one.insert(many());
						await one.buildIndex();
					}
					for (const seed of [1000, 1001, 1002])
						assert.deepEqual(
							ids(await engine.searchVector(vectorOf(seed), 10)),
							ids(await common.searchVector(vectorOf(seed), 10)),
						);
				},
			));

		// One project is all about sockets and says it briefly; in the other the word is rare. Each file's own counts would
		// rank them the other way round than the counts of all pieces.
		const skewed = () => [
			...Array.from({ length: 40 }, (_, id) =>
				piece(id, "sockets", `socket number${id} ${"filler ".repeat(id)}`),
			),
			...Array.from({ length: 40 }, (_, i) => {
				const extra = i === 0 ? `socket copper ${"filler ".repeat(30)}` : "";
				return piece(100 + i, "other", `${extra} garden${i} window signal`);
			}),
			piece(200, "other", "copper socket"),
			...Array.from({ length: 40 }, (_, i) =>
				piece(300 + i, "third", `copper wire${i} ${"filler ".repeat(i)}`),
			),
		];

		test(
			"words across projects are ranked with the counts of all pieces",
			{
				skip: !fts5,
			},
			() =>
				within(
					[openIn, (dir) => openSqliteVec(dir, DIMS)],
					async ({ engine }, { engine: common }) => {
						for (const one of [engine, common]) {
							await one.insert(skewed());
							await one.buildIndex();
						}
						const plain = { way: "plain" };
						for (const text of ["socket", "socket copper", "copper window"]) {
							const wanted = await common.searchText(text, 8, undefined, plain);
							const got = await engine.searchText(text, 8, undefined, plain);
							assert.deepEqual(ids(got), ids(wanted), text);
							for (const [i, hit] of got.entries())
								assert.ok(Math.abs(hit.score - wanted[i].score) < 1e-6, text);
						}
						// Joined by rank, each project's best comes first, whatever it is worth.
						const byRank = await engine.searchText("socket", 3, undefined, {
							way: "byRank",
						});
						assert.deepEqual(
							new Set(
								byRank.map((hit) => (hit.id < 100 ? "sockets" : "other")),
							),
							new Set(["sockets", "other"]),
						);
						assert.deepEqual((await engine.info()).wordWays, [
							"plain",
							"byRank",
						]);
					},
				),
		);

		test(
			"words across projects joined by score or by rank",
			{
				skip: fts5,
			},
			() =>
				within([openIn], async ({ engine }) => {
					await engine.insert(skewed());
					await engine.buildIndex();
					for (const way of ["pruned", "byRank"]) {
						const hits = await engine.searchText(
							"socket copper",
							3,
							undefined,
							{
								way,
							},
						);
						assert.equal(hits.length, 3, way);
					}
					// Only the piece that has both words is in all three lists' reach.
					assert.ok(
						ids(await engine.searchText("copper socket", 10)).includes(200),
					);
					assert.deepEqual((await engine.info()).wordWays, ["byRank"]);
				}),
		);
	});
}

describe("vec1's trained index", () => {
	const all = () =>
		Array.from({ length: 1500 }, (_, id) =>
			piece(id, id < 1200 ? "large" : "small", `word${id}`, {
				kind: id % 2 ? "code" : "de",
			}),
		);

	test("is trained for the large projects only, and finds pieces", () =>
		within(
			[(dir) => openVec1PerProject(dir, DIMS, { trainRows: 1000 })],
			async ({ engine }) => {
				await engine.insert(all());
				await engine.buildIndex();
				assert.equal((await engine.info()).trained, 1);
				for (const id of [0, 601, 1199, 1400])
					assert.equal((await engine.searchVector(vectorOf(id), 10))[0].id, id);
				const filter = {
					project: "large",
					kind: "code",
					since: all()[600].time,
				};
				const hits = await engine.searchVector(vectorOf(601), 10, filter);
				assert.equal(hits.length, 10);
				assert.equal(hits[0].id, 601);
				assert.ok(hits.every((hit) => hit.id % 2 === 1 && hit.id >= 600));
				// What arrives later is put into the trained index.
				await engine.insert([piece(2000, "large", "later")]);
				assert.equal(
					(await engine.searchVector(vectorOf(2000), 1))[0].id,
					2000,
				);
				await engine.rebuild();
				assert.equal((await engine.info()).trained, 1);
				assert.equal((await engine.searchVector(vectorOf(601), 1))[0].id, 601);
			},
		));
});

import { gzipSync } from "node:zlib";
import { NOTES_DB_COLUMN_TYPES } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type DatabaseFile,
	type HistoryFile,
	makeDatabaseFile,
	makeHistoryFile,
	readDatabaseFile,
	readHistoryFile,
} from "./database-format.js";

/** A small seeded generator, so that a failure can be repeated. */
function random(seed: number) {
	let s = seed;
	const next = () => {
		s = (Math.imul(s, 48271) + 1) >>> 0;
		return s / 2 ** 32;
	};
	const int = (n: number) => Math.floor(next() * n);
	const pick = <T>(list: readonly T[]) => list[int(list.length)] as T;
	const id = () =>
		Array.from({ length: 12 }, () =>
			pick([..."abcdefghijklmnopqrstuvwxyz0123456789"]),
		).join("");
	const text = () =>
		pick(["", "plain", "a\nb", 'q"uote\\', "\u{1f600} ü €", "\u2028 </x>"]);
	const value = (type: string): unknown => {
		switch (type) {
			case "number":
				return pick([0, -1.5, 1e21, 7]);
			case "checkbox":
				return true;
			case "date":
				return pick([
					{ time: false, start: "2026-12-24" },
					{ time: true, start: 1_800_000_000_000, end: 1_800_000_060_000 },
				]);
			case "choices":
				return [id(), id()];
			case "file":
				return [{ fileId: id(), name: text() || "f" }];
			case "thing":
				return { kind: "stack", id: "web", name: "web" };
			case "later":
				return { deep: [null, false, { x: text() }], n: 0 };
			default:
				return text();
		}
	};
	return { next, int, pick, id, text, value };
}

function database(seed: number): DatabaseFile {
	const r = random(seed);
	const types = [...NOTES_DB_COLUMN_TYPES, "later"];
	const columns = types.map((type) => ({
		id: r.id(),
		name: type,
		type,
		...(type === "later" ? { wants: { more: [1, 2] } } : {}),
	}));
	/** Deleted since: its values stay in the entries. */
	const gone = r.id();
	return {
		format: "neo-notes-database",
		version: 1,
		id: r.id(),
		title: r.text(),
		folders: [{ id: r.id(), title: "Home" }],
		tags: ["one"],
		createdAt: 1,
		updatedAt: 2,
		trashedAt: r.pick([null, 3]),
		rev: r.int(1000),
		schema: {
			titleName: "Name",
			columns,
			views: [{ id: r.id(), name: "All", kind: "gantt", later: true }],
			roles: {},
			fromLater: { a: null },
		},
		entries: Array.from({ length: r.int(1200) }, () => {
			const values: Record<string, unknown> = {};
			for (const column of columns)
				if (r.next() < 0.5) values[column.id] = r.value(column.type);
			if (r.next() < 0.3) values[gone] = r.text();
			return {
				id: r.id(),
				title: r.text(),
				values,
				sort: "a1",
				createdAt: r.int(10),
				updatedAt: r.int(10),
				deletedAt: r.pick([null, 4]),
				pageId: r.pick([null, r.id()]),
			};
		}),
		files: [{ id: r.id(), name: "a.png", storedName: "x.png" }],
	};
}

const rows = (file: DatabaseFile) =>
	file.entries.map(({ values, ...entry }) => ({
		...entry,
		data: JSON.stringify(values),
	}));
const make = async (file: DatabaseFile) => {
	const { format, version, entries, files, ...head } = file;
	return makeDatabaseFile(head, rows(file), () => files);
};

describe("the file of a database", () => {
	test("reads back exactly what was written", async () => {
		for (let seed = 1; seed <= 25; seed++) {
			const file = database(seed);
			const bytes = await make(file);
			const read = readDatabaseFile(bytes);
			if (!read.ok) throw new Error(`seed ${seed}: ${read.reason}`);
			expect(read.file, `seed ${seed}`).toEqual(file);
			expect(await make(read.file)).toEqual(bytes);
		}
	});

	test("is plain JSON that names its format", async () => {
		const bytes = await make(database(3));
		expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({
			format: "neo-notes-database",
			version: 1,
		});
		expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
	});

	test("asks for the files once, after every entry was read", async () => {
		const file = database(4);
		const { format, version, entries, files, ...head } = file;
		const seen: unknown[] = [];
		await makeDatabaseFile(
			head,
			rows(file),
			() => {
				expect(seen).toHaveLength(entries.length);
				return files;
			},
			(entry) => seen.push(entry),
		);
		expect(seen).toHaveLength(entries.length);
	});

	test("that is something else, newer or broken is refused", async () => {
		const file = database(5);
		for (const bytes of [
			"{",
			"[]",
			JSON.stringify({ ...file, format: "neo-notes-page" }),
			JSON.stringify({ ...file, version: 2 }),
			JSON.stringify({ ...file, entries: [{ id: 1 }] }),
		])
			expect(readDatabaseFile(bytes).ok).toBe(false);
		expect(
			readDatabaseFile(JSON.stringify({ ...file, version: 2 })),
		).toMatchObject({ reason: "The file is of a newer format" });
	});
});

describe("the history file of a database", () => {
	const history: HistoryFile = {
		format: "neo-notes-database-history",
		version: 1,
		id: "abcdefabcdef",
		versions: [
			{
				id: "aaaaaaaaaaaa",
				at: 5,
				reason: "a later reason",
				name: null,
				schema: { columns: [], fromLater: 1 },
			},
		],
	};

	test("is gzip and reads back exactly what was written", async () => {
		const bytes = await makeHistoryFile(history.id, history.versions);
		expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
		expect(readHistoryFile(bytes)).toEqual({ ok: true, file: history });
	});

	test("that is not one is refused", () => {
		expect(readHistoryFile(Buffer.from("x")).ok).toBe(false);
		expect(readHistoryFile(gzipSync("{}")).ok).toBe(false);
	});
});

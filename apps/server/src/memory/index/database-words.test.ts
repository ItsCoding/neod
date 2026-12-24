import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Which search database is in use is known to the store files alone (see "Another search database" in store.ts): the
// rest of Memory, the app and the users' page say nothing of it, so that another one changes none of them.

const root = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The store files of this folder, with their tests. `progress.ts` is the index's own notes, not the search database. */
const STORE_FILES =
	/^apps\/server\/src\/memory\/index\/(engine|per-project|vec1|sqlite-vec|sqlite-errors|train-child|progress|database-words)(\.test)?\.ts$/;

/** What reads the owner's commands and files of secrets names their programs, `sqlite3` among them. */
const READERS =
	/^packages\/shared\/src\/memory-(code|reach|values)(\.test)?\.ts$/;

async function filesBelow(path: string): Promise<string[]> {
	const entries = await readdir(join(root, path), {
		recursive: true,
		withFileTypes: true,
	});
	return entries
		.filter((entry) => entry.isFile())
		.map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

async function naming(files: string[], words: RegExp) {
	const found: string[] = [];
	for (const file of files)
		if (!STORE_FILES.test(file))
			for (const [at, line] of (await readFile(join(root, file), "utf8"))
				.split("\n")
				.entries())
				if (words.test(line)) found.push(`${file}:${at + 1}`);
	return found;
}

describe("the search database", () => {
	it("is named by its own files alone", async () => {
		const index = await filesBelow("apps/server/src/memory/index");
		const app = await filesBelow("apps/web/src/features/memory");
		const shared = (await filesBelow("packages/shared/src")).filter((file) =>
			/\/memory[^/]*\.ts$/.test(file),
		);
		// neod's own database is SQLite too: the rest of the server may say that, not which one searches
		const server = [
			...(await filesBelow("apps/server/src/memory")),
			...(await filesBelow("apps/server/src/routers")).filter((file) =>
				/\/memory[^/]*\.ts$/.test(file),
			),
		];
		expect(index.length).toBeGreaterThan(10);
		expect(app.length).toBeGreaterThan(3);
		expect(shared.length).toBeGreaterThan(0);
		const readers = shared.filter((file) => READERS.test(file));
		expect(
			await naming([...server, ...readers], /vec1|sqlite-?vec|fts5/i),
		).toEqual([]);
		expect(
			await naming(
				[
					...index,
					...app,
					...shared.filter((file) => !READERS.test(file)),
					"docs/memory.md",
				],
				/sqlite|vec1|fts5/i,
			),
		).toEqual([]);
	});
});

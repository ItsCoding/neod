import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// Every file operation of Drop goes to the confined file process (`files/client.ts`). Nothing else in the Drop sources may import
// the file system: neo must not touch the Drop root or the staging folder itself, whatever a share writer has planted there.

const dropDir = fileURLToPath(new URL(".", import.meta.url));
const serverSrc = join(dropDir, "..");

function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			// The file process and neo's side of it (target, client) are the only places that work with the file system.
			return name === "files" ? [] : sources(path);
		}
		return name.endsWith(".ts") &&
			!name.endsWith(".test.ts") &&
			name !== "test-support.ts"
			? [path]
			: [];
	});
}

const FS_IMPORT =
	/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:node:)?(?:fs|fs\/promises)["']/;

describe("the Drop sources", () => {
	const files = [
		...sources(dropDir),
		join(serverSrc, "routers", "drop.ts"),
		join(serverSrc, "settings", "drop.ts"),
	];

	test("there are sources to look at", () => {
		expect(files.length).toBeGreaterThan(10);
		expect(files.some((f) => f.endsWith("storage.ts"))).toBe(true);
		expect(files.some((f) => f.endsWith("uploads.ts"))).toBe(true);
	});

	test("none of them imports node:fs outside files/", () => {
		const offenders = files
			.filter((file) => FS_IMPORT.test(readFileSync(file, "utf8")))
			.map((file) => relative(serverSrc, file));
		expect(offenders).toEqual([]);
	});

	test("the detector sees the forms an import can take", () => {
		for (const text of [
			'import { open } from "node:fs/promises";',
			"import fs from 'node:fs';",
			'import { readFile } from "fs/promises";',
			'const fs = require("fs");',
			'const m = await import("node:fs");',
		]) {
			expect(FS_IMPORT.test(text)).toBe(true);
		}
		expect(FS_IMPORT.test('import { join } from "node:path";')).toBe(false);
	});
});

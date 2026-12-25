import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// The unlock program runs inside the initramfs with neod's own `node` and nothing else: no node_modules, no fastify, no zod. So every file
// of src/preboot (and the few statelock files it shares) may import only `node:*` built-ins and other files of that set.

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED_STATELOCK = [
	"recovery.ts",
	"header-backup.ts",
	"rate.ts",
	"addresses.ts",
	"page.ts",
];

const isTest = (name: string) => name.endsWith(".test.ts");

function prebootFiles(): string[] {
	return readdirSync(join(SRC, "preboot"))
		.filter((f) => f.endsWith(".ts") && !isTest(f))
		.map((f) => `preboot/${f}`);
}

const ALLOWED = new Set([
	...prebootFiles(),
	...SHARED_STATELOCK.map((f) => `statelock/${f}`),
]);

/** Every module specifier a source text imports, re-exports, imports dynamically or requires (type-only imports count too). */
export function specifiersOf(source: string): string[] {
	const out: string[] = [];
	const re =
		/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gm;
	for (let m = re.exec(source); m; m = re.exec(source))
		out.push(m[1] as string);
	return out;
}

/** The reasons a file's imports are not allowed (empty: fine). */
export function problemsOf(file: string, source: string): string[] {
	const problems: string[] = [];
	for (const spec of specifiersOf(source)) {
		if (spec.startsWith("node:")) continue;
		if (spec.startsWith("./") || spec.startsWith("../")) {
			const target = normalize(join(dirname(file), spec)).replace(
				/\.js$/,
				".ts",
			);
			if (!ALLOWED.has(target))
				problems.push(`${file}: ${spec} is not a file of the unlock image`);
			continue;
		}
		problems.push(`${file}: ${spec} is not a node: built-in`);
	}
	return problems;
}

describe("the unlock program's imports", () => {
	test("the checker itself refuses what it must", () => {
		expect(problemsOf("preboot/x.ts", 'import { z } from "zod";')).toHaveLength(
			1,
		);
		expect(
			problemsOf("preboot/x.ts", 'import type { A } from "@neo/shared";'),
		).toHaveLength(1);
		expect(problemsOf("preboot/x.ts", 'import fs from "fs";')).toHaveLength(1);
		expect(
			problemsOf("preboot/x.ts", 'const x = await import("fastify");'),
		).toHaveLength(1);
		expect(
			problemsOf("preboot/x.ts", 'export * from "../statelock/web.js";'),
		).toHaveLength(1);
		expect(
			problemsOf("preboot/x.ts", 'import "../statelock/config.js";'),
		).toHaveLength(1);
		expect(
			problemsOf(
				"preboot/x.ts",
				'import { a } from "node:fs";\nimport { b } from "./opener.js";\nimport { c } from "../statelock/recovery.js";',
			),
		).toEqual([]);
	});

	test("the set is what the plan names", () => {
		for (const f of [
			"preboot/opener.ts",
			"preboot/console.ts",
			"preboot/ssh-menu.ts",
			"preboot/restore-header.ts",
			"preboot/main.ts",
			"preboot/paths.ts",
		])
			expect(ALLOWED.has(f), f).toBe(true);
	});

	test("every file of the set imports only node: built-ins and files of the set", () => {
		const problems: string[] = [];
		for (const file of ALLOWED) {
			const source = readFileSync(join(SRC, file), "utf8");
			problems.push(...problemsOf(file, source));
		}
		expect(problems).toEqual([]);
		expect(relative(SRC, join(SRC, "preboot"))).toBe("preboot");
	});
});

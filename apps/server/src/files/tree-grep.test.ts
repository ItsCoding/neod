import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOps, type Ops } from "./ops.js";
import type { HelperRequest } from "./protocol.js";
import { globToRegExp } from "./search.js";

// The `tree` and `grep` ops of the file helper: what the Assistant's file tools list and search. Both read only, never follow a
// link, and stop at their limits.

let base = "";
let ops: Ops;
const real = (path: string) => join(base, path);
const body = async function* () {};

type Tree = Extract<HelperRequest, { op: "tree" }>;
type Grep = Extract<HelperRequest, { op: "grep" }>;

const tree = async (path: string, extra: Partial<Tree> = {}) =>
	(
		await ops.run(
			{ op: "tree", path, maxDepth: 2, maxEntries: 500, ...extra },
			body(),
		)
	).result as {
		entries: { path: string; type: string; size: number }[];
		truncated: boolean;
	};

const grep = async (path: string, extra: Partial<Grep> = {}, using = ops) =>
	(
		await using.run(
			{
				op: "grep",
				path,
				pattern: "needle",
				literal: true,
				glob: null,
				skip: [],
				maxMatches: 200,
				maxFileBytes: 2 * 1024 * 1024,
				...extra,
			},
			body(),
		)
	).result as {
		matches: {
			path: string;
			line: number;
			text: string;
			before: string | null;
			after: string | null;
		}[];
		truncated: boolean;
		skippedLarge: number;
		skippedBinary: number;
	};

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-tree-grep-"));
	mkdirSync(real("/p/a/b/c"), { recursive: true });
	mkdirSync(real("/p/src/deep"), { recursive: true });
	mkdirSync(real("/p/data"));
	writeFileSync(real("/p/top.txt"), "one\n");
	writeFileSync(real("/p/a/mid.txt"), "two\n");
	writeFileSync(real("/p/a/b/low.txt"), "three\n");
	writeFileSync(real("/p/a/b/c/bottom.txt"), "four\n");
	writeFileSync(
		real("/p/src/main.ts"),
		"before line\nconst needle = 1;\nafter line\n",
	);
	writeFileSync(real("/p/src/deep/util.ts"), "export const needle = 2;\n");
	writeFileSync(real("/p/src/readme.md"), "needle in the readme\n");
	writeFileSync(real("/p/data/rows.txt"), "needle in live data\n");
	ops = createOps({ root: base, user: "neo", searchBudgetMs: 400 });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("tree", () => {
	test("lists three levels down to the depth asked for, as relative paths", async () => {
		const { entries, truncated } = await tree("/p", { maxDepth: 2 });
		const paths = entries.map((e) => e.path);
		expect(paths).toContain("top.txt");
		expect(paths).toContain("a");
		expect(paths).toContain("a/mid.txt");
		expect(paths).toContain("a/b");
		expect(paths).not.toContain("a/b/low.txt");
		expect(truncated).toBe(false);
		expect(entries.find((e) => e.path === "a/b")?.type).toBe("dir");
		expect(entries.find((e) => e.path === "top.txt")).toMatchObject({
			type: "file",
			size: 4,
		});
	});

	test("depth 1 lists the folder's own entries only, and depth 4 reaches the fourth level", async () => {
		const one = (await tree("/p", { maxDepth: 1 })).entries.map((e) => e.path);
		expect(one.sort()).toEqual(["a", "data", "src", "top.txt"]);
		const four = (await tree("/p", { maxDepth: 4 })).entries.map((e) => e.path);
		expect(four).toContain("a/b/c/bottom.txt");
	});

	test("the entry cap sets truncated and keeps the upper levels (breadth first)", async () => {
		const { entries, truncated } = await tree("/p", {
			maxDepth: 4,
			maxEntries: 6,
		});
		expect(truncated).toBe(true);
		expect(entries).toHaveLength(6);
		// the four entries of the first level come before anything deeper
		expect(entries.slice(0, 4).every((e) => !e.path.includes("/"))).toBe(true);
	});

	test("a symlink is listed as a symlink and not entered", async () => {
		symlinkSync(real("/p/a"), real("/p/link-to-a"));
		const { entries } = await tree("/p", { maxDepth: 3 });
		expect(entries.find((e) => e.path === "link-to-a")?.type).toBe("symlink");
		expect(entries.some((e) => e.path.startsWith("link-to-a/"))).toBe(false);
	});

	test("depth and entry limits outside what the helper allows are refused", async () => {
		await expect(tree("/p", { maxDepth: 5 })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(tree("/p", { maxDepth: 0 })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(tree("/p", { maxEntries: 501 })).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a file or a missing folder is an error, not an empty answer", async () => {
		await expect(tree("/p/top.txt")).rejects.toMatchObject({
			code: "NOT_DIR",
		});
		await expect(tree("/p/missing")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("grep", () => {
	test("a literal search finds each hit with one line before and one after", async () => {
		const { matches } = await grep("/p/src", { glob: "main.ts" });
		expect(matches).toEqual([
			{
				path: "main.ts",
				line: 2,
				text: "const needle = 1;",
				before: "before line",
				after: "after line",
			},
		]);
	});

	test("the first line has no line before it, the last none after it", async () => {
		const { matches } = await grep("/p/src", { glob: "deep/util.ts" });
		expect(matches).toEqual([
			{
				path: "deep/util.ts",
				line: 1,
				text: "export const needle = 2;",
				before: null,
				after: null,
			},
		]);
	});

	test("a regular expression matches, and a literal is not read as one", async () => {
		const regex = await grep("/p/src", {
			pattern: "need[l]e = [0-1]",
			literal: false,
		});
		expect(regex.matches.map((m) => m.path).sort()).toEqual(["main.ts"]);
		const literal = await grep("/p/src", {
			pattern: "need[l]e",
			literal: true,
		});
		expect(literal.matches).toEqual([]);
	});

	test("a glob filters on the path below the folder", async () => {
		const { matches } = await grep("/p", { glob: "src/**/*.ts" });
		expect(matches.map((m) => m.path).sort()).toEqual([
			"src/deep/util.ts",
			"src/main.ts",
		]);
	});

	test("a glob without a slash matches the file name at any depth", async () => {
		const { matches } = await grep("/p", { glob: "*.ts" });
		expect(matches.map((m) => m.path).sort()).toEqual([
			"src/deep/util.ts",
			"src/main.ts",
		]);
	});

	test("a file over the size limit and a binary file are skipped and counted", async () => {
		writeFileSync(real("/p/big.txt"), `needle\n${"x".repeat(3 * 1024 * 1024)}`);
		writeFileSync(real("/p/bin.dat"), Buffer.from("needle\0binary"));
		const result = await grep("/p");
		expect(result.skippedLarge).toBe(1);
		expect(result.skippedBinary).toBe(1);
		expect(result.matches.some((m) => m.path === "big.txt")).toBe(false);
		expect(result.matches.some((m) => m.path === "bin.dat")).toBe(false);
	});

	test("skip leaves out a subtree and a file by their relative paths", async () => {
		const { matches } = await grep("/p", { skip: ["data", "src/deep"] });
		const paths = matches.map((m) => m.path).sort();
		expect(paths).toEqual(["src/main.ts", "src/readme.md"]);
		const one = await grep("/p", { skip: ["src/readme.md"] });
		expect(one.matches.map((m) => m.path)).not.toContain("src/readme.md");
	});

	// I-4: a count of hits in an env file would let a caller find a value one character at a time
	test("skipEnv leaves env files out at any depth, without counting them", async () => {
		writeFileSync(real("/p/.env"), "SECRET=needle\n");
		writeFileSync(real("/p/prod.env"), "SECRET=needle\n");
		mkdirSync(real("/p/conf"));
		writeFileSync(real("/p/conf/.env.local"), "SECRET=needle\n");
		writeFileSync(
			real("/p/conf/env.txt"),
			"needle in a file that only says env\n",
		);
		const all = await grep("/p");
		expect(all.matches.map((m) => m.path)).toEqual(
			expect.arrayContaining([".env", "prod.env", "conf/.env.local"]),
		);
		const some = await grep("/p", { skipEnv: true });
		const paths = some.matches.map((m) => m.path);
		expect(paths).not.toContain(".env");
		expect(paths).not.toContain("prod.env");
		expect(paths).not.toContain("conf/.env.local");
		expect(paths).toContain("conf/env.txt");
		expect(paths).toContain("src/main.ts");
		expect(some.skippedLarge).toBe(0);
		expect(some.skippedBinary).toBe(0);
	});

	// final review M-2: the helper's rule is the Assistant tools' rule, which ignores case
	test("skipEnv leaves out env files whatever the case of their names", async () => {
		writeFileSync(real("/p/APP.ENV"), "SECRET=needle\n");
		writeFileSync(real("/p/.Env.Prod"), "SECRET=needle\n");
		const some = await grep("/p", { skipEnv: true });
		const paths = some.matches.map((m) => m.path);
		expect(paths).not.toContain("APP.ENV");
		expect(paths).not.toContain(".Env.Prod");
		expect(paths).toContain("src/main.ts");
	});

	test("skip does not hide a sibling whose name only starts the same", async () => {
		mkdirSync(real("/p/data2"));
		writeFileSync(real("/p/data2/x.txt"), "needle\n");
		const { matches } = await grep("/p", { skip: ["data"] });
		expect(matches.map((m) => m.path)).toContain("data2/x.txt");
	});

	test("250 hits are cut at 200 and say so", async () => {
		writeFileSync(real("/p/many.txt"), "needle\n".repeat(250));
		const cut = await grep("/p", { glob: "many.txt", maxMatches: 200 });
		expect(cut.matches).toHaveLength(200);
		expect(cut.truncated).toBe(true);
	});

	test("a line over 1,000 characters is cut in the answer", async () => {
		writeFileSync(real("/p/long.txt"), `needle ${"y".repeat(5000)}\n`);
		const { matches } = await grep("/p", { glob: "long.txt" });
		expect(matches[0]?.text).toHaveLength(1000);
	});

	test("a link is not followed: what it points at is not searched", async () => {
		symlinkSync(real("/p/src"), real("/p/link-to-src"));
		symlinkSync(real("/p/src/readme.md"), real("/p/link-to-file"));
		const { matches } = await grep("/p");
		expect(matches.some((m) => m.path.startsWith("link-to-"))).toBe(false);
	});

	test("a pattern over 200 characters, an empty one and a broken one are refused", async () => {
		await expect(
			grep("/p", { pattern: "a".repeat(201), literal: false }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(grep("/p", { pattern: "" })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			grep("/p", { pattern: "(unclosed", literal: false }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a catastrophic regular expression ends within the budget and says truncated", async () => {
		writeFileSync(real("/p/evil.txt"), `${"a".repeat(60)}b\n`);
		const started = Date.now();
		const result = await grep("/p", {
			pattern: "(a+)+$",
			literal: false,
			glob: "evil.txt",
		});
		expect(Date.now() - started).toBeLessThan(5000);
		expect(result.truncated).toBe(true);
	});

	test("a missing folder and a file are errors, not empty answers", async () => {
		await expect(grep("/p/missing")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(grep("/p/top.txt")).rejects.toMatchObject({
			code: "NOT_DIR",
		});
	});

	test("limits outside what the helper allows are refused", async () => {
		await expect(grep("/p", { maxMatches: 201 })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			grep("/p", { maxFileBytes: 3 * 1024 * 1024 }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("globToRegExp", () => {
	const matches = (glob: string, path: string) => globToRegExp(glob).test(path);

	test("* stays inside one name, ** crosses folders, ? is one character", () => {
		expect(matches("*.ts", "a.ts")).toBe(true);
		expect(matches("*.ts", "src/a.ts")).toBe(false);
		expect(matches("src/**/*.ts", "src/a.ts")).toBe(true);
		expect(matches("src/**/*.ts", "src/x/y/a.ts")).toBe(true);
		expect(matches("src/**", "src/x/y")).toBe(true);
		expect(matches("a?c", "abc")).toBe(true);
		expect(matches("a?c", "a/c")).toBe(false);
	});

	test("{a,b} lists alternatives, and regular expression characters are plain", () => {
		expect(matches("*.{ts,tsx}", "a.tsx")).toBe(true);
		expect(matches("*.{ts,tsx}", "a.js")).toBe(false);
		expect(matches("a.b", "aXb")).toBe(false);
		expect(matches("(x)+.txt", "(x)+.txt")).toBe(true);
	});

	test("a glob that is too long or has too many wildcards is refused", () => {
		expect(() => globToRegExp("a".repeat(201))).toThrow();
		expect(() => globToRegExp("*a".repeat(11))).toThrow();
	});
});

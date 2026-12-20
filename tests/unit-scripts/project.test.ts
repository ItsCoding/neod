import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { checkProject, readRepo, syncProject } from "../../scripts/project.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SETTING = "packages/shared/src/project.ts";

/** A throwaway git checkout holding the project setting and one file that names another slug of this project. */
function foreignTree(readme: string): string {
	const root = mkdtempSync(join(tmpdir(), "neo-project-"));
	mkdirSync(join(root, "packages/shared/src"), { recursive: true });
	writeFileSync(join(root, SETTING), readFileSync(join(ROOT, SETTING)));
	writeFileSync(join(root, "README.md"), readme);
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "-A"], { cwd: root });
	return root;
}

describe("project setting script", () => {
	test("the tree names only the project's slug (check passes on the repository)", () => {
		expect(checkProject(ROOT)).toEqual([]);
	});

	test("a tracked file that names another slug of this project fails with file and line", () => {
		const repo = readRepo(ROOT);
		const [, name] = repo.split("/");
		const root = foreignTree(
			`# neo\n\nSee https://github.com/someone-else/${name}/issues for bugs.\n`,
		);
		expect(checkProject(root)).toEqual([
			{ file: "README.md", line: 3, found: `someone-else/${name}` },
		]);
	});

	test("sync rewrites the foreign slug to the project's slug, and check passes afterwards", () => {
		const repo = readRepo(ROOT);
		const [, name] = repo.split("/");
		const root = foreignTree(
			`See https://github.com/someone-else/${name}.git and https://someone-else.github.io/${name}/\n`,
		);
		expect(syncProject(root)).toEqual(["README.md"]);
		expect(readFileSync(join(root, "README.md"), "utf8")).toBe(
			`See https://github.com/${repo}.git and https://${repo.split("/")[0]?.toLowerCase()}.github.io/${name}/\n`,
		);
		expect(checkProject(root)).toEqual([]);
	});

	test("a different project name is not this project, and sample data under docs/design is left alone", () => {
		const root = foreignTree("https://github.com/someone-else/other-tool\n");
		expect(checkProject(root)).toEqual([]);
		const repo = readRepo(ROOT);
		const [, name] = repo.split("/");
		mkdirSync(join(root, "docs/design"), { recursive: true });
		writeFileSync(
			join(root, "docs/design/mock.js"),
			`'https://github.com/dark/${name}'\n`,
		);
		execFileSync("git", ["add", "-A"], { cwd: root });
		expect(checkProject(root)).toEqual([]);
	});
});

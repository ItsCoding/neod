import { describe, expect, test } from "vitest";
import {
	docsUrl,
	PROJECT,
	releasesApiUrl,
	repoUrl,
	sourceUrl,
} from "./project.js";

describe("project setting", () => {
	test("the repository is an owner and a name, and the copyright names the authors", () => {
		expect(PROJECT.repo).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
		expect(PROJECT.copyright).toBe("The neod authors");
	});

	test("the URLs are built from the repository", () => {
		expect(repoUrl()).toBe(`https://github.com/${PROJECT.repo}`);
		expect(releasesApiUrl()).toBe(
			`https://api.github.com/repos/${PROJECT.repo}/releases`,
		);
	});

	test("the docs site is GitHub Pages of the repository, with a path below its root", () => {
		const [owner, name] = PROJECT.repo.split("/");
		expect(docsUrl()).toBe(
			`https://${owner?.toLowerCase()}.github.io/${name}/`,
		);
		expect(docsUrl("/guide/install")).toBe(
			`https://${owner?.toLowerCase()}.github.io/${name}/guide/install`,
		);
	});
});

describe("sourceUrl", () => {
	const repo = repoUrl();

	test("a release names its tag", () => {
		expect(sourceUrl("1.0.0")).toBe(`${repo}/tree/v1.0.0`);
	});

	test("a build from a checkout names its commit", () => {
		expect(sourceUrl("1.0.0-abc1234")).toBe(`${repo}/commit/abc1234`);
	});

	test("a dirty build names the commit it was built from", () => {
		expect(sourceUrl("1.0.0-abc1234-dirty")).toBe(`${repo}/commit/abc1234`);
	});

	test("a version it does not know links to the repository", () => {
		expect(sourceUrl("unknown")).toBe(repo);
		expect(sourceUrl("1.0.0-rc1")).toBe(repo);
	});
});

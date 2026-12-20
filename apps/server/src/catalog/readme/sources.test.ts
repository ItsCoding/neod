import { describe, expect, test } from "vitest";
import {
	blobBase,
	docsHostOf,
	imageHosts,
	REPO_OVERRIDES,
	rawBase,
	readmeUrl,
	repoOfApp,
	repoOfImage,
	repoOfUrl,
	repoUrl,
	templateUrl,
} from "./sources.js";

describe("the repository of an app", () => {
	test.each([
		["https://github.com/actualbudget/actual", "actualbudget/actual"],
		["https://github.com/actualbudget/actual/", "actualbudget/actual"],
		["https://github.com/o/r/tree/main/docs#install", "o/r"],
		["https://www.github.com/o/r.git", "o/r"],
		["http://github.com/o/r", "o/r"],
		["https://github.com/o/r?tab=readme", "o/r"],
	])("%s is %s", (address, repo) => {
		const found = repoOfUrl(address);
		expect(found && `${found.owner}/${found.name}`).toBe(repo);
	});

	test.each([
		null,
		"",
		"not a url",
		"https://example.org/o/r",
		"https://github.com.evil.example/o/r",
		"https://evil.example/github.com/o/r",
		"https://github.com/",
		"https://github.com/o",
		"https://github.com/orgs/acme/projects",
		"https://github.com/sponsors/acme",
		"https://github.com/o/..",
		"https://github.com/o/r%2F..%2Fx",
		"https://gitlab.com/o/r",
		"javascript:alert(1)",
	])("%s names none", (address) => {
		expect(repoOfUrl(address)).toBeNull();
	});

	test("a ghcr.io image names the repository of the same name, other registries say nothing", () => {
		expect(repoOfImage("ghcr.io/o/r:1.2")).toEqual({ owner: "o", name: "r" });
		expect(repoOfImage("ghcr.io/o/r@sha256:abc")).toEqual({
			owner: "o",
			name: "r",
		});
		for (const image of [
			"ghcr.io/o/r/sub:1",
			"ghcr.io/o",
			"docker.io/o/r",
			"o/r",
			"nginx:1",
			"lscr.io/linuxserver/x",
			"evil.example/ghcr.io/o/r",
			null,
		])
			expect(repoOfImage(image), String(image)).toBeNull();
	});

	test("the documentation address comes first, then the images in order", () => {
		const services = [{ image: "postgres:16" }, { image: "ghcr.io/a/b:1" }];
		expect(
			repoOfApp({ documentation: "https://github.com/o/r", services }),
		).toEqual({
			owner: "o",
			name: "r",
		});
		expect(
			repoOfApp({ documentation: "https://example.org/docs", services }),
		).toEqual({
			owner: "a",
			name: "b",
		});
		expect(
			repoOfApp({ documentation: null, services: [{ image: null }] }),
		).toBeNull();
	});

	test("addresses made from a repository are fixed forms", () => {
		const repo = { owner: "o", name: "r" };
		expect(repoUrl(repo)).toBe("https://github.com/o/r");
		expect(readmeUrl(repo, "README.md").href).toBe(
			"https://raw.githubusercontent.com/o/r/HEAD/README.md",
		);
		expect(rawBase(repo)).toBe("https://raw.githubusercontent.com/o/r/HEAD/");
		expect(blobBase(repo)).toBe("https://github.com/o/r/blob/HEAD/");
	});
});

describe("the hosts images may come from", () => {
	test("GitHub's own hosts, and no others", () => {
		const allow = imageHosts(null);
		for (const host of [
			"raw.githubusercontent.com",
			"github.com",
			"user-images.githubusercontent.com",
			"private-user-images.githubusercontent.com",
			"objects.githubusercontent.com",
			"camo.githubusercontent.com",
			"avatars.githubusercontent.com",
		])
			expect(allow(host), host).toBe(true);
		for (const host of [
			"img.shields.io",
			"example.org",
			"githubusercontent.com",
			"evil.githubusercontent.com.example.org",
			"gist.githubusercontent.com",
			"127.0.0.1",
			"localhost",
			"",
		])
			expect(allow(host), host).toBe(false);
	});

	test("the host of the documentation address is added, only when it is https", () => {
		expect(
			imageHosts("https://docs.example.org/guide")("docs.example.org"),
		).toBe(true);
		expect(
			imageHosts("https://docs.example.org/guide")("other.example.org"),
		).toBe(false);
		expect(
			imageHosts("http://docs.example.org/guide")("docs.example.org"),
		).toBe(false);
		expect(imageHosts("javascript:alert(1)")("alert(1)")).toBe(false);
		expect(docsHostOf("https://Docs.Example.org:8443/x")).toBe(
			"docs.example.org",
		);
		expect(docsHostOf(null)).toBeNull();
	});
});

describe("the template's page", () => {
	test("uses the repository and catalog path, not its adapter's repository", () => {
		expect(templateUrl("linuxserver", "Apps/Firefox/docker-compose.yml")).toBe(
			"https://github.com/WisdomSky/LinuxServer-AppStore/blob/main/Apps/Firefox/docker-compose.yml",
		);
	});

	test("a Dokploy template is its folder in the repository", () => {
		expect(templateUrl("dokploy", "blueprints/notes")).toBe(
			"https://github.com/Dokploy/templates/tree/main/blueprints/notes",
		);
	});

	test("a plain Compose app is its folder in the repository", () => {
		expect(templateUrl("haxxnet", "examples/notes")).toBe(
			"https://github.com/Haxxnet/Compose-Examples/tree/main/examples/notes",
		);
	});

	test("a CapRover template is its file in the repository", () => {
		expect(templateUrl("caprover", "public/v5/apps/notes.yml")).toBe(
			"https://github.com/caprover/one-click-apps/blob/master/public/v5/apps/notes.yml",
		);
	});

	test("is the Coolify repository's file; an odd file name gives none", () => {
		expect(templateUrl("coolify", "templates/compose/grist.yaml")).toBe(
			"https://github.com/coollabsio/coolify/blob/main/templates/compose/grist.yaml",
		);
		// a manifest stored by v1 has the file name alone, until the next refresh
		expect(templateUrl("coolify", "grist.yaml")).toBe(
			"https://github.com/coollabsio/coolify/blob/main/templates/compose/grist.yaml",
		);
		expect(templateUrl("coolify", "a b.yaml")).toBeNull();
		expect(templateUrl("coolify", "../x.yaml")).toBeNull();
		expect(templateUrl("coolify", "")).toBeNull();
		expect(templateUrl("coolify", null)).toBeNull();
	});
});

describe("more of what a template says", () => {
	test("a github.io pages site names its repository", () => {
		expect(repoOfUrl("https://owner.github.io/proj/docs/")).toEqual({
			owner: "owner",
			name: "proj",
		});
		expect(repoOfUrl("https://owner.github.io/")).toEqual({
			owner: "owner",
			name: "owner.github.io",
		});
		for (const bad of [
			"https://github.io/proj",
			"https://evil.example/owner.github.io/proj",
			"https://a.b.github.io/proj",
			"https://owner.github.io.evil.example/proj",
		])
			expect(repoOfUrl(bad), bad).toBeNull();
	});

	test("the template's hints come after its documentation and before its image", () => {
		const base = {
			documentation: "https://example.org",
			services: [{ image: "ghcr.io/img/owner:1" }],
		};
		expect(
			repoOfApp({ ...base, repoHints: ["https://github.com/hint/repo"] }),
		).toEqual({
			owner: "hint",
			name: "repo",
		});
		expect(repoOfApp({ ...base, repoHints: [] })).toEqual({
			owner: "img",
			name: "owner",
		});
		expect(
			repoOfApp({
				...base,
				documentation: "https://github.com/doc/repo",
				repoHints: ["https://github.com/hint/repo"],
			}),
		).toEqual({ owner: "doc", name: "repo" });
		// a hint that is no repository is passed over
		expect(
			repoOfApp({
				...base,
				repoHints: ["https://github.com/orgs/x", "https://example.org"],
			}),
		).toEqual({
			owner: "img",
			name: "owner",
		});
	});

	test("the small table names a project that its template does not, and only that", () => {
		const none = {
			documentation: "https://actualbudget.org/docs/install/docker",
			services: [{ image: "actualbudget/actual-server:26.11.0" }],
		};
		expect(repoOfApp(none)).toBeNull();
		expect(repoOfApp({ ...none, appId: "actualbudget" })).toEqual({
			owner: "actualbudget",
			name: "actual",
		});
		expect(repoOfApp({ ...none, appId: "constructor" })).toBeNull();
		expect(repoOfApp({ ...none, appId: "other" })).toBeNull();
		for (const [id, address] of Object.entries(REPO_OVERRIDES)) {
			expect(id).toMatch(/^[a-z0-9_-]+$/);
			expect(repoOfUrl(address), id).not.toBeNull();
		}
	});
});

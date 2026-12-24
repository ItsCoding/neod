import {
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { afterAll, describe, expect, test } from "vitest";
import { anchorCaches, buildReads } from "./build-reads.js";

const dirs = { root: "/srv/stacks/blog", base: "/srv/stacks/blog/deploy" };

const reads = (build: unknown, extra: Partial<ComposeModel> = {}) =>
	buildReads({ services: { web: { build } }, ...extra } as ComposeModel, dirs);

const nothing = { read: [], write: [], make: [], list: [], refused: [] };

describe("what the build sections of a model name", () => {
	test("the short form: the context, from where relative paths start", () => {
		expect(reads("./app").read).toEqual(["/srv/stacks/blog/deploy/app"]);
		expect(reads("../../../shared-code").read).toEqual(["/srv/shared-code"]);
		expect(reads("/srv/shared-code").read).toEqual(["/srv/shared-code"]);
	});

	test("no build section names nothing", () => {
		expect(
			buildReads(
				{ services: { web: { image: "busybox", volumes: ["/srv/x:/x"] } } },
				dirs,
			),
		).toEqual(nothing);
	});

	test("the long form: context, Dockerfile with its ignore file, its folder listed", () => {
		expect(
			reads({ context: "/srv/app", dockerfile: "/srv/docker/web.Dockerfile" }),
		).toEqual({
			...nothing,
			read: [
				"/srv/app",
				"/srv/docker/web.Dockerfile",
				"/srv/docker/web.Dockerfile.dockerignore",
			],
			list: ["/srv/docker"],
		});
		// relative to the context, not to where the compose file's paths start
		expect(
			reads({ context: "/srv/app", dockerfile: "../docker/Dockerfile" }).read,
		).toContain("/srv/docker/Dockerfile");
	});

	test.each([
		["a map", { lib: "/srv/lib", up: "../up" }],
		["a list", ["lib=/srv/lib", "up=../up"]],
	])("additional contexts as %s", (_what, additional_contexts) => {
		expect(reads({ context: ".", additional_contexts }).read).toEqual([
			"/srv/stacks/blog/deploy",
			"/srv/lib",
			"/srv/stacks/blog/up",
		]);
	});

	test("an OCI layout, with and without a tag", () => {
		expect(
			reads({
				context: ".",
				additional_contexts: {
					a: "oci-layout:///srv/layouts/a",
					b: "oci-layout:///srv/layouts/b:latest",
				},
			}).read,
		).toEqual([
			"/srv/stacks/blog/deploy",
			"/srv/layouts/a",
			"/srv/layouts/b:latest",
			"/srv/layouts/b",
		]);
	});

	test("remote contexts are not paths of this host", () => {
		for (const context of [
			"https://example.com/repo.git",
			"git@example.com:repo.git",
			"docker-image://alpine",
		])
			expect(reads({ context })).toEqual(nothing);
		expect(
			reads({
				context: "https://example.com/repo.git",
				additional_contexts: {
					a: "docker-image://alpine",
					b: "service:other",
				},
			}),
		).toEqual(nothing);
	});

	test.each([
		["strings", ["default=/srv/keys/id"]],
		["a map", { default: "/srv/keys/id" }],
	])("ssh keys as %s; the agent's socket names no file", (_what, ssh) => {
		expect(reads({ context: "/srv/app", ssh }).read).toEqual([
			"/srv/app",
			"/srv/keys/id",
		]);
		expect(reads({ context: "/srv/app", ssh: ["default"] }).read).toEqual([
			"/srv/app",
		]);
	});

	test("build secrets that are files, by name and by entry; other secrets are the daemon's", () => {
		const secrets = {
			a: { file: "/srv/secrets/a" },
			b: { file: "./b" },
			c: { environment: "C" },
			runtime: { file: "/srv/secrets/runtime" },
		};
		expect(
			reads(
				{
					context: "/srv/app",
					secrets: ["a", { source: "b", target: "x" }, "c", "missing"],
				},
				{ secrets },
			).read,
		).toEqual(["/srv/app", "/srv/secrets/a", "/srv/stacks/blog/deploy/b"]);
	});

	test("a local build cache is read from and written to; its folder is made first", () => {
		expect(
			reads({
				context: "/srv/app",
				cache_from: [
					"type=local,src=/srv/cache/in",
					"type=local,src=./old",
					"type=registry,ref=x",
				],
				cache_to: ["type=local,dest=/srv/cache/out", "type=local,dest=./c"],
			}),
		).toEqual({
			...nothing,
			read: ["/srv/app", "/srv/cache/in", "/srv/stacks/blog/deploy/old"],
			write: ["/srv/cache/out", "/srv/stacks/blog/deploy/c"],
			// a source outside the stack's folder is not made
			make: [
				"/srv/stacks/blog/deploy/old",
				"/srv/cache/out",
				"/srv/stacks/blog/deploy/c",
			],
		});
	});

	test("a path neod refuses is not given, wherever the build names it", () => {
		const found = reads(
			{
				context: "/etc/neo",
				dockerfile: "/var/lib/neo/Dockerfile",
				additional_contexts: { a: "/var/lib/neo/stacks/other" },
				ssh: ["default=/root/.ssh/id"],
				cache_to: ["type=local,dest=/etc/cache"],
				secrets: ["s"],
			},
			{ secrets: { s: { file: "/etc/shadow" } } },
		);
		expect(found.read).toEqual([]);
		expect(found.write).toEqual([]);
		expect(found.make).toEqual([]);
		expect(found.list).toEqual([]);
		expect(found.refused).toEqual([
			"/etc/neo",
			"/var/lib/neo/Dockerfile",
			"/var/lib/neo/stacks/other",
			"/root/.ssh/id",
			"/etc/cache",
			"/etc/shadow",
		]);
	});
});

describe("a local build cache written as a relative path", () => {
	const model = (cache_to: string[]) =>
		({
			services: { web: { build: { context: "/x", cache_to } } },
		}) as ComposeModel;
	const after = (entry: string) =>
		(
			anchorCaches(model([entry]), dirs).services.web as {
				build: { cache_to: string[] };
			}
		).build.cache_to[0];

	test("is named from where the model's relative paths start", () => {
		expect(after("type=local,dest=./cache,mode=max")).toBe(
			"type=local,dest=/srv/stacks/blog/deploy/cache,mode=max",
		);
		expect(after("type=local,src=cache")).toBe(
			"type=local,src=/srv/stacks/blog/deploy/cache",
		);
		// what `buildReads` gives for the same entry
		expect(after("type=local,dest=../../shared")).toBe(
			`type=local,dest=${reads({ cache_to: ["type=local,dest=../../shared"] }).write[0]}`,
		);
	});

	test("anything else stays as written, and the model is the same one", () => {
		for (const entry of [
			"user/app:cache",
			"type=registry,ref=user/app:cache",
			"type=local,dest=/srv/cache",
		]) {
			const given = model([entry]);
			expect(anchorCaches(given, dirs)).toBe(given);
		}
	});
});

describe("an entry is read as the builder reads it", () => {
	test("a cache key in any case, a field in quotes, a bare path of a local cache", () => {
		expect(reads({ cache_to: ["type=local,Dest=/srv/cache/a"] }).write).toEqual(
			["/srv/cache/a"],
		);
		expect(
			reads({ cache_to: ['type=local,"dest=/srv/cache/b,c"'] }).write,
		).toEqual(["/srv/cache/b,c"]);
		expect(reads({ cache_from: ["type=local,SRC=../../x"] }).read).toContain(
			"/srv/stacks/x",
		);
		// bare, and leading out of the stack's folder: judged like any other
		expect(
			reads({ cache_to: ["type=local,dest=a/../../../other"] }).write,
		).toEqual(["/srv/stacks/other"]);
		// not a path: nothing of the host
		expect(reads({ cache_to: ["type=registry,ref=user/app"] }).write).toEqual(
			[],
		);
	});

	test("several ssh keys in one entry", () => {
		const two = ["/srv/keys/a", "/srv/keys/b"];
		expect(reads({ ssh: ["id=/srv/keys/a,/srv/keys/b"] }).read).toEqual(
			expect.arrayContaining(two),
		);
		expect(reads({ ssh: { id: "/srv/keys/a,/srv/keys/b" } }).read).toEqual(
			expect.arrayContaining(two),
		);
	});
});

describe("the ignore file of a Dockerfile outside the folder", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-ignore-")));
	afterAll(() => rmSync(base, { recursive: true, force: true }));

	test("is judged like the rest: a link to a place no build may open is not given", () => {
		writeFileSync(join(base, "web.Dockerfile"), "FROM busybox\n");
		symlinkSync("/root/.ssh/id", join(base, "web.Dockerfile.dockerignore"));
		const got = reads({
			context: ".",
			dockerfile: join(base, "web.Dockerfile"),
		});
		expect(got.read).not.toContain(join(base, "web.Dockerfile.dockerignore"));
		expect(got.refused).toEqual([join(base, "web.Dockerfile.dockerignore")]);
	});
});

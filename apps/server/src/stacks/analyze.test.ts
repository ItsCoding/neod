import { readFileSync } from "node:fs";
import type { ComposeModel } from "@neo/host";
import { describe, expect, test } from "vitest";
import { analyzeCompose } from "./analyze.js";

const DIR = "/srv/fixture";
const read = (file: string) =>
	readFileSync(new URL(`./__fixtures__/${file}`, import.meta.url), "utf8");
const model = (name: string, kind: "config" | "raw" = "config") =>
	JSON.parse(read(`${name}.${kind}.json`)) as ComposeModel;
const ctx = (
	name: string,
	extra: Partial<Parameters<typeof analyzeCompose>[1]> = {},
) => ({
	projectDir: DIR,
	nasMounts: [],
	warnings: [],
	rawModel: model(name, "raw"),
	...extra,
});

describe("analyzeCompose", () => {
	test("a clean project is ok and lists its service", () => {
		const check = analyzeCompose(model("clean"), ctx("clean"));
		expect(check.ok).toBe(true);
		expect(check.issues).toEqual([]);
		expect(check.services).toEqual([
			{
				name: "web",
				image: "busybox:1.37",
				build: false,
				ports: [],
				exposes: [],
				networkMode: null,
				mounts: [
					{
						kind: "volume",
						source: "data",
						target: "/data",
						readOnly: false,
						origin: "compose",
						exists: null,
						nas: null,
						service: "web",
					},
				],
			},
		]);
		expect(check.risks).toEqual([]);
	});

	// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax in a test name
	test("${A:-x} has a default, $$B is not a variable, ${C:?err} is required, used-by lists the services", () => {
		const check = analyzeCompose(
			model("vars"),
			ctx("vars", {
				warnings: [
					`The "D" variable is not set. Defaulting to a blank string.`,
				],
			}),
		);
		expect(check.variables).toEqual([
			{
				name: "A",
				hasDefault: true,
				required: false,
				usedBy: ["api", "worker"],
			},
			{ name: "C", hasDefault: false, required: true, usedBy: ["api"] },
			{ name: "D", hasDefault: false, required: false, usedBy: ["api"] },
			{ name: "E", hasDefault: true, required: false, usedBy: ["worker"] },
		]);
		expect(check.variables.some((v) => v.name === "B")).toBe(false);
		expect(check.issues).toEqual([
			{
				severity: "warning",
				code: "variable",
				service: null,
				message: "D has no value yet",
				line: null,
			},
		]);
		expect(check.ok).toBe(true);
	});

	test("a variable only named by Compose's warning is listed too", () => {
		const check = analyzeCompose(
			model("clean"),
			ctx("clean", {
				warnings: [
					`The "ZED" variable is not set. Defaulting to a blank string.`,
				],
			}),
		);
		expect(check.variables.map((v) => v.name)).toContain("ZED");
	});

	test("nested defaults are scanned", () => {
		const raw: ComposeModel = {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: compose syntax
			services: { a: { image: "x", command: "${A:-${B}}" } },
		};
		const check = analyzeCompose(raw, {
			projectDir: DIR,
			nasMounts: [],
			warnings: [],
			rawModel: raw,
		});
		expect(check.variables.map((v) => v.name)).toEqual(["A", "B"]);
	});

	test("ports and mounts of the caps fixture", () => {
		const check = analyzeCompose(model("caps"), ctx("caps"));
		expect(check.services[0]?.ports).toEqual([
			{ container: 80, protocol: "tcp" },
		]);
		expect(check.risks).toContain("published_ports");
		expect(check.ok).toBe(true);
	});

	test("a bind below a listed, mounted share is a nas mount", () => {
		const check = analyzeCompose(
			model("binds"),
			ctx("binds", {
				nasMounts: [{ name: "nas", path: "/mnt/neo/nas", mounted: true }],
			}),
		);
		const mounts = check.services[0]?.mounts ?? [];
		expect(mounts.map((m) => m.kind)).toEqual(["bind", "bind", "nas", "tmpfs"]);
		expect(mounts[2]?.nas).toEqual({ mount: "nas", mounted: true });
		expect(check.ok).toBe(true);
	});

	test("a share that is down is a nas-down error", () => {
		const check = analyzeCompose(
			model("binds"),
			ctx("binds", {
				nasMounts: [{ name: "nas", path: "/mnt/neo/nas", mounted: false }],
			}),
		);
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => i.code)).toEqual(["nas-down"]);
	});

	test("without a storage service every /mnt/neo bind is a nas-path error", () => {
		const check = analyzeCompose(model("binds"), ctx("binds"));
		expect(check.ok).toBe(false);
		expect(check.issues.map((i) => i.code)).toEqual(["nas-path"]);
		expect(check.issues[0]?.service).toBe("media");
	});

	test("the share root itself cannot be mounted", () => {
		const m: ComposeModel = {
			services: {
				a: {
					image: "x",
					volumes: [{ type: "bind", source: "/mnt/neo/nas", target: "/n" }],
				},
			},
		};
		const check = analyzeCompose(m, {
			projectDir: DIR,
			nasMounts: [{ name: "nas", path: "/mnt/neo/nas", mounted: true }],
			warnings: [],
		});
		expect(check.issues.map((i) => i.code)).toEqual(["nas-path"]);
		expect(check.issues[0]?.message).toMatch(/not the whole share/);
	});

	describe("NG: the root of a read-only share as a read-only bind", () => {
		const root = (
			source: string,
			extra: Record<string, unknown> = { read_only: true },
		): ComposeModel => ({
			services: {
				a: {
					image: "x",
					volumes: [{ type: "bind", source, target: "/media", ...extra }],
				},
			},
		});
		const share = (extra: { mounted?: boolean; readOnly?: boolean }) => ({
			name: "movies",
			path: "/mnt/neo/movies",
			mounted: true,
			...extra,
		});
		const check = (m: ComposeModel, nasMounts: ReturnType<typeof share>[]) =>
			analyzeCompose(m, { projectDir: DIR, nasMounts, warnings: [] });

		test("a read-only share root mounted :ro is accepted", () => {
			const result = check(root("/mnt/neo/movies"), [
				share({ readOnly: true }),
			]);
			expect(result.issues).toEqual([]);
			expect(result.ok).toBe(true);
			expect(result.services[0]?.mounts[0]).toMatchObject({
				kind: "nas",
				source: "/mnt/neo/movies",
				readOnly: true,
				nas: { mount: "movies", mounted: true },
			});
			// a trailing slash and a . segment are the same folder
			expect(
				check(root("/mnt/neo/movies/"), [share({ readOnly: true })]).issues,
			).toEqual([]);
			expect(
				check(root("/mnt/neo/./movies"), [share({ readOnly: true })]).issues,
			).toEqual([]);
		});

		test("a read-only share root without :ro, or with an explicit rw, is refused and says :ro", () => {
			for (const extra of [{}, { read_only: false }]) {
				const result = check(root("/mnt/neo/movies", extra), [
					share({ readOnly: true }),
				]);
				expect(result.ok).toBe(false);
				expect(result.issues.map((i) => i.code)).toEqual(["nas-path"]);
				expect(result.issues[0]?.message).toMatch(/:ro/);
			}
		});

		test("a read-write share root stays refused, even with :ro", () => {
			for (const readOnly of [false, undefined]) {
				const result = check(root("/mnt/neo/movies"), [share({ readOnly })]);
				expect(result.ok).toBe(false);
				expect(result.issues.map((i) => i.code)).toEqual(["nas-path"]);
				expect(result.issues[0]?.message).toMatch(/not the whole share/);
			}
		});

		test("a read-only share that is down is nas-down, never an empty local folder", () => {
			const result = check(root("/mnt/neo/movies"), [
				share({ readOnly: true, mounted: false }),
			]);
			expect(result.ok).toBe(false);
			expect(result.issues.map((i) => i.code)).toEqual(["nas-down"]);
		});

		test("a share without the docker purpose (not in the list) is refused", () => {
			const result = check(root("/mnt/neo/movies"), []);
			expect(result.ok).toBe(false);
			expect(result.issues.map((i) => i.code)).toEqual(["nas-path"]);
		});

		test("/mnt/neo itself, a path that merely starts with the share path and an escape by .. are refused", () => {
			const nasMounts = [share({ readOnly: true })];
			for (const source of [
				"/mnt/neo",
				"/mnt/neo/movies-other",
				"/mnt/neo/moviesx/",
				"/mnt/neo/movies/../other",
				"/mnt/neo/movies/../../neo/other",
			]) {
				const result = check(root(source), nasMounts);
				expect(result.ok, source).toBe(false);
				expect(
					result.issues.some((i) => i.code === "nas-path"),
					source,
				).toBe(true);
			}
		});

		test("a subfolder of a read-only share keeps working, :ro or not", () => {
			for (const extra of [{ read_only: true }, {}])
				expect(
					check(root("/mnt/neo/movies/films", extra), [
						share({ readOnly: true }),
					]).issues,
				).toEqual([]);
		});
	});

	test("D7 refusals make the check not ok, D8 flags do not", () => {
		const refused = analyzeCompose(model("config-file"), ctx("config-file"));
		expect(refused.ok).toBe(false);
		const risky = analyzeCompose(model("privileged"), ctx("privileged"));
		expect(risky.ok).toBe(true);
		expect(risky.risks).toEqual(["privileged"]);
	});

	test("an NFS-driver volume is an nfs-volume", () => {
		const m: ComposeModel = {
			services: {
				a: {
					image: "x",
					volumes: [{ type: "volume", source: "n", target: "/n" }],
				},
			},
			volumes: { n: { driver: "local", driver_opts: { type: "nfs" } } },
		};
		const check = analyzeCompose(m, {
			projectDir: DIR,
			nasMounts: [],
			warnings: [],
		});
		expect(check.services[0]?.mounts[0]?.kind).toBe("nfs-volume");
	});
});

describe("analyzeCompose, mounts name their service", () => {
	test("two services with a bind at the same path each carry their own", () => {
		const service = (source: string) => ({
			image: "busybox:1.37",
			volumes: [{ type: "bind", source, target: "/data" }],
		});
		const two: ComposeModel = {
			services: {
				web: service("/srv/web"),
				worker: service("/srv/worker"),
			},
		};
		const check = analyzeCompose(two, {
			projectDir: DIR,
			nasMounts: [],
			warnings: [],
			rawModel: two,
		});
		expect(
			check.services.flatMap((s) =>
				s.mounts.map((m) => [s.name, m.service, m.target]),
			),
		).toEqual([
			["web", "web", "/data"],
			["worker", "worker", "/data"],
		]);
	});
});

describe("analyzeCompose, git compose file in a subfolder", () => {
	const m = (source: string): ComposeModel => ({
		services: {
			a: {
				image: "busybox",
				volumes: [{ type: "bind", source, target: "/d" }],
			},
		},
	});
	const root = "/srv/stacks/news";

	test("a relative bind source is resolved from baseDir", () => {
		const check = analyzeCompose(m("./data"), {
			projectDir: root,
			baseDir: `${root}/deploy/neo`,
			nasMounts: [],
			warnings: [],
		});
		expect(check.services[0]?.mounts[0]?.source).toBe(
			`${root}/deploy/neo/data`,
		);
	});

	test("without baseDir the project folder is the base, as before", () => {
		const check = analyzeCompose(m("./data"), {
			projectDir: root,
			nasMounts: [],
			warnings: [],
		});
		expect(check.services[0]?.mounts[0]?.source).toBe(`${root}/data`);
	});

	test("a context above the checkout is refused, the checkout root is not", () => {
		const ctxOf = (context: string): ComposeModel => ({
			services: { a: { build: { context } } },
		});
		const run = (context: string) =>
			analyzeCompose(ctxOf(context), {
				projectDir: root,
				baseDir: `${root}/deploy/neo`,
				nasMounts: [],
				warnings: [],
			});
		expect(run(root).issues.filter((i) => i.code === "refused-path")).toEqual(
			[],
		);
		expect(run("/srv").ok).toBe(false);
		expect(run("../../..").ok).toBe(false);
		expect(
			run("../..").issues.filter((i) => i.code === "refused-path"),
		).toEqual([]);
	});
});

import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComposeModel } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildReads, pinBuildLinks } from "./build-reads.js";
import { composeReads } from "./stack-file.js";

// A build input written in the stack's folder that is a link: followed once, at the deploy, where it leads to a place a build
// may name without a question (`shared/`, standing in for /srv, /mnt and /media here).

let base: string;
let stack: string;
let other: string;
let shared: string;
let elsewhere: string;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-build-links-")));
	stack = join(base, "stacks", "blog");
	other = join(base, "stacks", "shop");
	shared = join(base, "shared");
	elsewhere = join(base, "elsewhere");
	for (const dir of [
		join(stack, "own"),
		join(other, "data"),
		join(shared, "code"),
		join(shared, "cache"),
		join(elsewhere, "code"),
	])
		mkdirSync(dir, { recursive: true });
	writeFileSync(join(shared, "code", "key"), "k");
	symlinkSync(join(shared, "code"), join(stack, "linked"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const pin = (model: ComposeModel) =>
	pinBuildLinks(
		model,
		{ root: stack, base: stack },
		{ stacksRoot: join(base, "stacks"), roots: [shared, join(base, "stacks")] },
	);
const model = (build: unknown, extra: Partial<ComposeModel> = {}) =>
	({ services: { web: { build } }, ...extra }) as ComposeModel;
const buildOf = (of: ComposeModel) =>
	(of.services.web as { build: Record<string, unknown> }).build;

describe("a build input that is a link of the stack's folder", () => {
	test("every place that names it is given the place itself, and the limit then has it by that name", () => {
		const before = model(
			{
				context: join(stack, "linked"),
				dockerfile: "Dockerfile",
				additional_contexts: {
					a: join(stack, "linked"),
					b: `oci-layout://${join(stack, "linked")}:latest`,
					c: "docker-image://busybox",
				},
				ssh: [`k=${join(stack, "linked", "key")}`, "default"],
				cache_from: [`type=local,src=${join(stack, "linked")}`],
				cache_to: ["type=local,dest=./linked/new"],
				secrets: ["s"],
			},
			{ secrets: { s: { file: join(stack, "linked", "key") } } },
		);
		const text = JSON.stringify(before);
		const got = pin(before);
		const code = join(shared, "code");
		expect(buildOf(got.model)).toEqual({
			context: code,
			dockerfile: "Dockerfile",
			additional_contexts: {
				a: code,
				b: `oci-layout://${code}:latest`,
				c: "docker-image://busybox",
			},
			ssh: [`k=${join(code, "key")}`, "default"],
			cache_from: [`type=local,src=${code}`],
			cache_to: [`type=local,dest=${join(code, "new")}`],
			secrets: ["s"],
		});
		expect(got.model.secrets?.s).toEqual({ file: join(code, "key") });
		expect(got.pinned).toContainEqual({
			written: join(stack, "linked"),
			target: code,
		});
		// the model that was judged is not changed
		expect(JSON.stringify(before)).toBe(text);
		// nothing the build names goes through the folder's link any more
		const reads = buildReads(got.model, { root: stack, base: stack });
		expect(
			[...reads.read, ...reads.write].filter((p) =>
				p.includes(join(stack, "linked")),
			),
		).toEqual([]);
	});

	test("the list form of contexts and ssh, and a Dockerfile that is a link itself", () => {
		writeFileSync(join(shared, "web.Dockerfile"), "FROM busybox\n");
		symlinkSync(
			join(shared, "web.Dockerfile"),
			join(stack, "own", "Dockerfile"),
		);
		const got = pin(
			model({
				context: join(stack, "own"),
				dockerfile: "Dockerfile",
				additional_contexts: [`a=${join(stack, "linked")}`],
			}),
		);
		expect(buildOf(got.model)).toEqual({
			context: join(stack, "own"),
			dockerfile: join(shared, "web.Dockerfile"),
			additional_contexts: [`a=${join(shared, "code")}`],
		});
	});

	test.each([
		["another stack's folder", () => join(other, "data")],
		["a place a build asks about", () => join(elsewhere, "code")],
		["one of the folders as a whole", () => shared],
		["neod's own folder", () => "/var/lib/neo"],
		["a folder of the stack itself", () => join(stack, "own")],
	])("a link to %s stays as it is written", (_what, to) => {
		symlinkSync(to(), join(stack, "far"));
		const before = model({ context: join(stack, "far") });
		const got = pin(before);
		expect(got.pinned).toEqual([]);
		expect(got.model).toBe(before);
	});

	test("a path written outside the folder stays as it is written", () => {
		symlinkSync(join(shared, "code"), join(shared, "way"));
		const got = pin(model({ context: join(shared, "way") }));
		expect(got.pinned).toEqual([]);
	});

	// what neod's own check of the files does with such a link before Compose runs, which is not loosened by the above
	test("the check of the files refuses a linked build folder written plainly, and leaves one written with a variable", () => {
		const reads = (context: string) => {
			const file = join(stack, "compose.yaml");
			writeFileSync(file, `services:\n  web:\n    build: ${context}\n`);
			return composeReads({
				composeFile: file,
				composeDir: stack,
				projectDir: stack,
			}).issues.map((i) => i.message);
		};
		expect(reads("./linked").join("\n")).toContain(
			"it is a link that leads outside the stack's folder",
		);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a compose variable
		expect(reads("${CTX}")).toEqual([]);
	});
});

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComposeProject } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { nextProjectOf } from "./apply.js";
import { claimOwner } from "./box-owner.js";
import { removeFromBox } from "./box-remove.js";
import { composeProjectOf, stackLayout } from "./layout.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	shownBy,
	stackHarness,
	waitFor,
} from "./test-support.js";

// What the process that runs Compose may open is taken from the project it is called with: the folders are named at every
// place that makes one, or a stack's own files would be out of reach.

let h: StackHarness;
let calls: { verb: string; project: ComposeProject }[];

beforeEach(() => {
	h = stackHarness();
	calls = [];
	const compose = h.host.docker.compose as unknown as Record<
		string,
		(project: ComposeProject, ...rest: unknown[]) => unknown
	>;
	for (const verb of [
		"config",
		"mergedText",
		"up",
		"down",
		"action",
		"pull",
		"ps",
		"images",
	]) {
		const real = (compose[verb] as (...args: unknown[]) => unknown).bind(
			compose,
		);
		compose[verb] = (project, ...rest) => {
			calls.push({ verb, project });
			return real(project, ...rest);
		};
	}
});
afterEach(async () => {
	await h.close();
});

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string): Promise<void> {
	const { jobId } = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
		shown: await shownBy(h.service, name),
	});
	await over(jobId);
}

/** The calls since `from`: each names the stack's folder (a root or the folder itself) and what it may read besides. */
function expectFolders(from: number, row: StackRow, verbs: string[]): void {
	const l = h.service.layoutOf(row);
	const made = calls.slice(from);
	expect([...new Set(made.map((c) => c.verb))].sort()).toEqual(
		expect.arrayContaining(verbs.sort()),
	);
	for (const { verb, project } of made) {
		expect(project.reads, verb).toBeDefined();
		// a call that works in a private folder of neod's (an older revision's model) reads the stack's folder by name
		if (project.reads?.includes(l.projectDir)) continue;
		expect(project.root ?? project.directory, verb).toBe(l.projectDir);
		expect(project.reads, verb).toContain(l.neoDir);
	}
}

describe("every Compose project names its folders", () => {
	test("the projects of a stack: deployed, next and from the folder", () => {
		const layout = stackLayout(
			{ projects: "/srv/stacks", state: "/var/lib/neo/stacks" },
			{
				id: "abcdefghijkl",
				name: "news",
				source: {
					kind: "git",
					url: "https://example.test/repo.git",
					branch: "main",
					composePath: "deploy/neo/compose.yaml",
					auth: "none",
					allowLan: false,
				},
			},
		);
		for (const project of [
			composeProjectOf("news", layout, () => false),
			composeProjectOf("news", layout, (p) => p === layout.frozen),
			nextProjectOf("news", layout),
		]) {
			// the checkout, not only the folder of the compose file
			expect(project.directory).toBe("/srv/stacks/news/deploy/neo");
			expect(project.root).toBe("/srv/stacks/news");
			expect(project.reads).toEqual(["/var/lib/neo/stacks/abcdefghijkl"]);
		}
	});

	test("the editor's check of a new stack has only its private folder", async () => {
		await h.service.validate({ name: "fresh", text: SIMPLE_COMPOSE });
		expect(calls.length).toBeGreaterThan(0);
		for (const { project } of calls) {
			expect(project.root).toBeUndefined();
			expect(project.reads).toEqual([project.directory]);
		}
	});

	test("the editor's check of a git stack: the checkout, not only the folder of the compose file", async () => {
		await h.service.create(inlineInput("news", { compose: SIMPLE_COMPOSE }));
		const made = h.service.store.byName("news") as StackRow;
		h.service.store.update(
			made.id,
			{
				source: {
					kind: "git",
					url: "https://example.test/repo.git",
					branch: "main",
					composePath: "deploy/compose.yaml",
					auth: "none",
					allowLan: false,
				},
			},
			h.now.value,
		);
		const row = h.service.store.byName("news") as StackRow;
		const l = h.service.layoutOf(row);
		mkdirSync(l.composeDir, { recursive: true });
		writeFileSync(l.composeFile, SIMPLE_COMPOSE);
		const from = calls.length;
		await h.service.validate({ name: "news", text: SIMPLE_COMPOSE });
		const made2 = calls.slice(from);
		expect(made2.length).toBeGreaterThan(0);
		for (const { project } of made2) {
			expect(project.directory).toBe(l.composeDir);
			expect(project.directory).not.toBe(l.projectDir);
			expect(project.root).toBe(l.projectDir);
			expect(project.reads).toEqual([l.neoDir]);
		}
	});

	test("an inline stack: check, deploy, actions, a second check and removal", async () => {
		await h.service.create(inlineInput("blog", { compose: SIMPLE_COMPOSE }));
		const row = h.service.store.byName("blog") as StackRow;
		let from = calls.length;
		await deploy("blog");
		expectFolders(from, row, ["config", "mergedText", "pull", "up", "ps"]);

		from = calls.length;
		await h.service.validate({
			name: "blog",
			text: `${SIMPLE_COMPOSE}    privileged: true\n`,
		});
		expectFolders(from, row, ["config"]);

		from = calls.length;
		await h.service.project("blog");
		for (const action of ["stop", "start", "down", "up"] as const)
			await over(
				(await h.service.action({ name: "blog", action, opId: opId() })).jobId,
			);
		expectFolders(from, row, ["action", "down", "up"]);

		from = calls.length;
		const { jobId } = await h.service.delete({
			name: "blog",
			opId: opId(),
			removeVolumes: false,
			removeProjectDir: false,
			confirm: "blog",
		} as never);
		await over(jobId);
		const downs = calls.slice(from).filter((c) => c.verb === "down");
		expect(downs.length).toBeGreaterThan(0);
		for (const { project } of downs) expect(project.reads).toHaveLength(1);
	});

	test("a directory stack: the owner's folder", async () => {
		const dir = join(h.dirs.base, "owner-apps", "site");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), SIMPLE_COMPOSE);
		await h.service.create(
			inlineInput("site", {
				source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
				compose: undefined,
			}),
		);
		const row = h.service.store.byName("site") as StackRow;
		const from = calls.length;
		await h.service.validate({ name: "site", text: SIMPLE_COMPOSE });
		await deploy("site");
		expectFolders(from, row, ["config", "up"]);
	});

	test("the removal of an app on another box", async () => {
		const roots = { projects: h.dirs.projects, state: h.dirs.state };
		const stack = { id: "abcdefghijkl", name: "far" };
		const layout = stackLayout(roots, {
			...stack,
			source: { kind: "inline" },
		});
		mkdirSync(layout.neoDir, { recursive: true });
		claimOwner(roots, layout, {
			stackId: stack.id,
			name: stack.name,
			box: "box-2",
			createdBy: "test",
		});
		mkdirSync(layout.projectDir, { recursive: true });
		writeFileSync(layout.frozen, JSON.stringify({ services: { web: {} } }));
		writeFileSync(layout.override, "services: {}\n");
		await removeFromBox(
			{
				stackId: stack.id,
				name: stack.name,
				removeVolumes: false,
				removeProjectDir: true,
			},
			{
				roots,
				docker: h.host.docker,
				log: () => {},
				signal: new AbortController().signal,
				step: () => {},
				progress: () => {},
			},
		);
		const down = calls.find((c) => c.verb === "down");
		expect(down?.project.root).toBe(layout.projectDir);
		expect(down?.project.reads).toEqual([layout.neoDir]);
		if (existsSync(layout.projectDir))
			rmSync(layout.projectDir, { recursive: true });
	});
});

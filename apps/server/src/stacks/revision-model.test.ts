import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { revisionModel } from "./allowed.js";
import type { RevisionRow, StackRow } from "./store.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

// The model of an old revision is made in a private folder of neod's. A file of the stack's own folder that the revision
// names in full is still its own; another folder's is not.

let h: StackHarness;

beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

const write = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};

async function remade(path: (folder: string) => string) {
	await h.service.create(inlineInput("mine"));
	const row = h.service.store.byName("mine") as StackRow;
	const folder = h.service.layoutOf(row).projectDir;
	write(join(folder, "app.env"), "A=1\n");
	write(join(folder, "../other/app.env"), "A=2\n");
	const work = join(folder, "../work");
	const stackEnv = join(work, "stack.env");
	const secretsEnv = join(work, "secrets.env");
	write(stackEnv, "");
	write(secretsEnv, "");
	return revisionModel({
		row,
		revision: {
			composeText: `services:\n  web:\n    image: busybox:1.36\n    env_file: ${path(folder)}\n`,
			envPlain: {},
		} as unknown as RevisionRow,
		compose: h.host.docker.compose,
		env: { materialise: () => ({ stackEnv, secretsEnv }) } as never,
		work,
		folder,
	});
}

test("an env_file of the stack's folder written in full still makes a model", async () => {
	const model = await remade((folder) => join(folder, "app.env"));
	expect(Object.keys(model?.services ?? {})).toEqual(["web"]);
});

test("one of another folder makes none", async () => {
	expect(await remade((folder) => join(folder, "../other/app.env"))).toBeNull();
});

test("the call for an old revision works in the private folder and may read the stack's folder", async () => {
	const compose = h.host.docker.compose;
	const real = compose.config.bind(compose);
	const asked: Parameters<typeof real>[0][] = [];
	compose.config = (project, o) => {
		asked.push(project);
		return real(project, o);
	};
	await remade((folder) => join(folder, "app.env"));
	const folder = h.service.layoutOf(
		h.service.store.byName("mine") as StackRow,
	).projectDir;
	const last = asked.at(-1);
	expect(last?.directory).toBe(join(folder, "../work"));
	// neod's private folder is its own; the stack's folder is judged like any path
	expect(last?.reads).toEqual([last?.directory]);
	expect(last?.also).toEqual([folder]);
});

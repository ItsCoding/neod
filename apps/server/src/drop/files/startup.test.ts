import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	checkStartupIds,
	ROOT_ID_FILE,
	STAGING_ID_FILE,
	StartupMismatch,
} from "./startup.js";

let dir: string;
let root: string;
let staging: string;
let idDir: string;
const idOf = (path: string) => {
	const info = statSync(path);
	return `${info.dev}:${info.ino}\n`;
};
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-su-")));
	root = join(dir, "root");
	staging = join(dir, "staging");
	idDir = join(dir, "id");
	mkdirSync(root);
	mkdirSync(staging);
	mkdirSync(idDir);
	writeFileSync(join(idDir, ROOT_ID_FILE), idOf(root));
	writeFileSync(join(idDir, STAGING_ID_FILE), idOf(staging));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = () => checkStartupIds({ root, staging, idDir });

describe("the start-up id check", () => {
	test("passes when both folders are the ones neod recorded", async () => {
		await expect(check()).resolves.toBeUndefined();
	});

	test("fails when the root was swapped for another folder", async () => {
		renameSync(root, join(dir, "root-old"));
		mkdirSync(root);
		await expect(check()).rejects.toMatchObject({
			name: "StartupMismatch",
			tree: "root",
		});
	});

	test("fails when staging was swapped for another folder", async () => {
		renameSync(staging, join(dir, "staging-old"));
		mkdirSync(staging);
		await expect(check()).rejects.toMatchObject({ tree: "staging" });
	});

	test("fails when the root is a link (to the very folder neod recorded, or to anything)", async () => {
		const real = join(dir, "real");
		renameSync(root, real);
		symlinkSync(real, root);
		await expect(check()).rejects.toBeInstanceOf(StartupMismatch);
	});

	test("fails when a folder is gone or is a file", async () => {
		rmSync(staging, { recursive: true });
		await expect(check()).rejects.toMatchObject({ tree: "staging" });
		writeFileSync(staging, "x");
		await expect(check()).rejects.toMatchObject({ tree: "staging" });
	});

	test("fails when an id file is missing or holds something else", async () => {
		rmSync(join(idDir, ROOT_ID_FILE));
		await expect(check()).rejects.toMatchObject({ tree: "root" });
		writeFileSync(join(idDir, ROOT_ID_FILE), "1:2\n");
		await expect(check()).rejects.toMatchObject({ tree: "root" });
	});
});

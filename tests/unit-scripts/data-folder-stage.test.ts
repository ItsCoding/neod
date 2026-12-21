import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// Stage 72 makes the folders of this server's disk that neo writes into: the stacks, and the App Store's folders for the
// owner's files. The "folders" block runs here with stand-ins that record what it would do; `-e` and `ls` are real.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(`${INSTALL}${path}`, "utf8");
const base = mkdtempSync(join(tmpdir(), "neo-data-folder-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** What the block does with `/srv/data` at `data`; `ids` and `mode` are what `stat` would say of it. */
function foldersBlock(data: string, ids = "0:0", mode = "root 755"): string[] {
	const stage = read("stages/72-docker.sh");
	const block = stage.slice(
		stage.indexOf("# ---- folders ----"),
		stage.indexOf("# ---- neo-proxy ----"),
	);
	const paths = read("lib.sh")
		.split("\n")
		.filter((line) => /^NEO_(STACKS|DATA)_(DIR|GROUP)=/.test(line))
		.join("\n");
	const script = [
		"set -euo pipefail",
		"NEO_USER=neo NEO_STACKS_STATE=/state/stacks NEO_DOCKER_STATE=/state/docker",
		paths,
		`NEO_DATA_DIR='${data}'`,
		'for name in install chgrp chmod warn; do eval "$name() { echo $name \\"\\$@\\"; }"; done',
		`stat() { case "$*" in *%u:%g*) echo '${ids}' ;; *) echo '${mode}' ;; esac; }`,
		block,
	].join("\n");
	const run = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(run.stderr).toBe("");
	return run.stdout.split("\n").filter(Boolean);
}

const folder = (name: string, file?: string) => {
	const path = join(base, name);
	mkdirSync(path);
	if (file) writeFileSync(join(path, file), "x");
	return path;
};
const of = (done: string[], path: string) =>
	done.filter((line) => line.includes(path));
const made = (path: string) => [
	`install -d -m 2775 -o root -g neo-stacks ${path}`,
	`chgrp neo-stacks ${path}`,
	`chmod 2775 ${path}`,
];

describe("stage 72: the folders", () => {
	// a fresh install: the owner's files live in the home folder (docs/storage-order.md), so no new /srv/data
	test("does not make the data folder when there is none, but makes the stacks folder", () => {
		const data = join(base, "absent");
		const done = foldersBlock(data);
		expect(of(done, data)).toEqual([]);
		expect(of(done, "/srv/stacks")).toEqual(made("/srv/stacks"));
	});

	test("does not make anything of a link that points nowhere, and warns", () => {
		const dangling = join(base, "dangling");
		symlinkSync(join(base, "nowhere"), dangling);
		const done = of(foldersBlock(dangling), dangling);
		expect(done).toHaveLength(1);
		expect(done[0]).toMatch(/^warn .*left as it is/);
	});

	// the state lock's binds make such a folder before this stage, on an encrypted host
	test("sets up an empty folder of root's: nobody's data", () => {
		const data = folder("empty");
		expect(of(foldersBlock(data), data)).toEqual(made(data));
	});

	test.each([
		["has something in it", folder("full", "note.txt"), "0:0"],
		["has an owner of its own", folder("owned"), "1000:1000"],
	])("leaves a folder that %s as it is, and says so", (_, data, ids) => {
		const done = of(foldersBlock(data, ids, "user 750"), data);
		expect(done).toHaveLength(1);
		expect(done[0]).toMatch(/^warn .*left as it is/);
	});

	test("leaves a link and a file as they are", () => {
		const link = join(base, "link");
		symlinkSync(folder("target"), link);
		const file = join(base, "file");
		writeFileSync(file, "x");
		for (const data of [link, file]) {
			const done = of(foldersBlock(data), data);
			expect(done).toHaveLength(1);
			expect(done[0]).toMatch(/^warn /);
		}
	});

	test("says nothing of a folder that is already as neod makes it", () => {
		const data = folder("ours", "app.db");
		expect(of(foldersBlock(data, "0:1234", "neo-stacks 2775"), data)).toEqual(
			[],
		);
	});

	test("uninstall says that the folder stays", () => {
		expect(read("uninstall.sh")).toContain("$NEO_DATA_DIR");
		expect(read("uninstall.sh")).not.toMatch(/rm [^\n]*\$NEO_DATA_DIR/);
	});
});

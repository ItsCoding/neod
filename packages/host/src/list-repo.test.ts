import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LIST_REPO_SCRIPT, splitRepoLines } from "./list-repo.js";
import { remoteCommand } from "./quote.js";

// The script runs on computers neod knows nothing about, so it is run here by real shells: the login shell reads the quoted
// command line, `sh` runs the script. A fake "tmux" prints the listing.
let dir = "";
let listing = "";
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-list-"));
	mkdirSync(join(dir, "my repo", ".git"), { recursive: true });
	mkdirSync(join(dir, "my repo", "apps", "web"), { recursive: true });
	mkdirSync(join(dir, "plain"));
	listing = [
		`neo-aaaaaaaaaa:1700000000:0:node:${join(dir, "my repo", "apps", "web")}`,
		`neo-bbbbbbbbbb:1700000000:1:bash:${join(dir, "plain")}`,
		`neo-cccccccccc:1700000000:0:bash:${join(dir, "my repo")}`,
		"neo-dddddddddd:1700000000:0:bash:",
		"neo-eeeeeeeeee:1700000000:0:bash:/nowhere/$(touch pwned)`x`",
	].join("\n");
	writeFileSync(join(dir, "listing"), `${listing}\n`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const shells = [
	"/bin/sh",
	"/bin/dash",
	"/bin/bash",
	"/bin/csh",
	"/bin/zsh",
].filter(existsSync);

const run = (shell: string, script: string, words: string[]) => {
	const started = Date.now();
	const result = spawnSync(
		shell,
		["-c", remoteCommand("sh", "-c", script, "neo-list", ...words)],
		{ cwd: dir, encoding: "utf8", timeout: 20_000 },
	);
	return { ...result, ms: Date.now() - started };
};

describe.each(shells)("the listing with repositories (%s)", (shell) => {
	test("prints the listing, then the repository of each line that has one", () => {
		const result = run(shell, LIST_REPO_SCRIPT, ["cat", "listing"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(
			`${listing}\n:repo:1:my repo\n:repo:3:my repo\n:repo-done\n`,
		);
		expect(splitRepoLines(result.stdout)).toEqual({
			listing: `${listing}\n`,
			repos: new Map([
				[0, "my repo"],
				[2, "my repo"],
			]),
			done: true,
		});
		expect(existsSync(join(dir, "pwned"))).toBe(false);
	});

	test("a listing that fails keeps its status and what it said", () => {
		const result = run(shell, LIST_REPO_SCRIPT, [
			"sh",
			"-c",
			"echo 'no server running on x' >&2; exit 1",
		]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("no server running on x");
		expect(result.stdout).toBe("");
	});

	test("a missing tmux is still 127", () => {
		expect(run(shell, LIST_REPO_SCRIPT, ["no-such-tmux-here"]).status).toBe(
			127,
		);
	});

	test("an empty listing stays empty", () => {
		const result = run(shell, LIST_REPO_SCRIPT, ["true"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(":repo-done\n");
	});

	// a dead network mount: the look never returns and cannot be killed; here a program that outlives the script stands in
	test("a look that hangs is left behind after 2 s, with the whole listing", () => {
		const hanging = LIST_REPO_SCRIPT.replace('[ -e "$d/.git" ]', "sleep 15");
		expect(hanging).not.toBe(LIST_REPO_SCRIPT);
		const result = run(shell, hanging, ["cat", "listing"]);
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(`${listing}\n`);
		expect(splitRepoLines(result.stdout).done).toBe(false);
		expect(result.ms).toBeLessThan(8000);
	});
});

test("the script is one line without what a csh login shell would expand", () => {
	// a `!` before a blank is left alone by csh
	expect(LIST_REPO_SCRIPT).not.toMatch(/\n|!(?![ =(])|\\\\/);
});

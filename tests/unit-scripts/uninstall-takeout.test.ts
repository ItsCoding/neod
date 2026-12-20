import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// install/uninstall.sh and the Google Photos import folder: `--purge` deletes neo's user, so what neo owns below /srv/takeout goes
// to root and nothing is deleted. The worker's image goes by the ID the releases recorded too. The functions are cut out of
// uninstall.sh; `chown` is a stand-in that writes down what it was asked.
const uninstall = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "uninstall.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		uninstall,
	);
	if (!m) throw new Error(`${name} is not in uninstall.sh`);
	return m[0];
}

const base = mkdtempSync(join(tmpdir(), "neo-uninstall-takeout-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const me = userInfo().username;
const ID = `sha256:${"ef".repeat(32)}`;

function run(root: string, neoUser: string, call: string) {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "chown"),
		`#!/bin/sh\necho "$@" >>'${root}/chown.log'\n`,
	);
	chmodSync(join(bin, "chown"), 0o755);
	const script = [
		"set -euo pipefail",
		`PATH='${bin}':$PATH`,
		`NEO_TAKEOUT_DIR='${root}/takeout' NEO_USER='${neoUser}' NEO_OPT='${root}/opt'`,
		fn("neo_takeout_files_to_root"),
		fn("neo_takeout_image_ids"),
		call,
	].join("\n");
	const out = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(out.stderr).toBe("");
	let asked = "";
	try {
		asked = readFileSync(join(root, "chown.log"), "utf8");
	} catch {
		// never called
	}
	return { out: out.stdout, asked };
}

function folder(name: string) {
	const root = mkdtempSync(join(base, `${name}-`));
	mkdirSync(join(root, "takeout/copy/Library"), { recursive: true });
	writeFileSync(join(root, "takeout/copy/Library/a.jpg"), "x");
	return root;
}

describe("uninstall.sh --purge and the Google Photos import folder", () => {
	test("what neod owns goes to root, nothing is deleted", () => {
		const root = folder("neos");
		const { asked } = run(root, me, "neo_takeout_files_to_root");
		expect(asked).toContain("-h root");
		expect(asked).toContain(join(root, "takeout/copy/Library/a.jpg"));
		expect(readFileSync(join(root, "takeout/copy/Library/a.jpg"), "utf8")).toBe(
			"x",
		);
	});

	test.skipIf(process.getuid?.() === 0)(
		"what somebody else owns stays theirs",
		() => {
			const root = folder("theirs");
			expect(run(root, "root", "neo_takeout_files_to_root").asked).toBe("");
		},
	);

	test("a missing folder is nothing to do", () => {
		const root = mkdtempSync(join(base, "none-"));
		expect(run(root, me, "neo_takeout_files_to_root").asked).toBe("");
	});

	test("the worker's images are found by their recorded ID, and nothing else", () => {
		const root = mkdtempSync(join(base, "ids-"));
		for (const [version, text] of [
			["1.0.0", `${ID}\n`],
			["1.0.1", `${ID}\n`],
			["1.0.2", "not an id; rm -rf /\n"],
		]) {
			mkdirSync(join(root, "opt/releases", String(version), "app/takeout"), {
				recursive: true,
			});
			writeFileSync(
				join(root, "opt/releases", String(version), "app/takeout/IMAGE_ID"),
				String(text),
			);
		}
		expect(run(root, me, "neo_takeout_image_ids").out).toBe(`${ID}\n`);
	});

	test("the script removes the worker's containers and image and says the folder stays", () => {
		expect(uninstall).toContain("label=dev.neo.takeout");
		expect(uninstall).toContain("local/neo-takeout");
		expect(uninstall).toContain("neo_takeout_files_to_root\n");
		expect(uninstall).toMatch(/Google Photos import in \$NEO_TAKEOUT_DIR/);
	});
});

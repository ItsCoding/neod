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

// install/uninstall.sh and the iCloud archive: `--purge` deletes neo's user, so what neo owns below /srv/icloud goes to root. What
// somebody else owns there (the owner's own files in a folder they had before) is not touched. The worker's images are removed by
// the ID the releases recorded too, not only by the tag (a moved tag leaves the image without one). The functions are cut out of
// uninstall.sh; `chown` and `docker` are stand-ins that write down what they were asked.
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

const base = mkdtempSync(join(tmpdir(), "neo-uninstall-icloud-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const me = userInfo().username;
const ID = `sha256:${"cd".repeat(32)}`;

/** Runs a function of the script with a `chown` stand-in on the PATH; returns what it printed and what `chown` was asked. */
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
		`NEO_ICLOUD_DIR='${root}/icloud' NEO_USER='${neoUser}' NEO_OPT='${root}/opt'`,
		fn("neo_icloud_files_to_root"),
		fn("neo_icloud_image_ids"),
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

function archive(name: string) {
	const root = mkdtempSync(join(base, `${name}-`));
	mkdirSync(join(root, "icloud/Photos"), { recursive: true });
	writeFileSync(join(root, "icloud/Photos/a.heic"), "x");
	return root;
}

describe("uninstall.sh --purge and the iCloud archive", () => {
	test("what neod owns goes to root, links are not followed", () => {
		const root = archive("neos");
		const { asked } = run(root, me, "neo_icloud_files_to_root");
		expect(asked).toContain("-h root");
		expect(asked).toContain(join(root, "icloud/Photos/a.heic"));
	});

	// as root the owner of every file is root
	test.skipIf(process.getuid?.() === 0)(
		"what somebody else owns stays theirs",
		() => {
			const root = archive("theirs");
			expect(run(root, "root", "neo_icloud_files_to_root").asked).toBe("");
		},
	);

	test("a missing folder is nothing to do", () => {
		const root = mkdtempSync(join(base, "none-"));
		expect(run(root, me, "neo_icloud_files_to_root").asked).toBe("");
	});

	test("the images of the releases are found by their recorded ID, and nothing else", () => {
		const root = mkdtempSync(join(base, "ids-"));
		for (const [version, text] of [
			["1.0.0", `${ID}\n`],
			["1.0.1", `${ID}\n`],
			["1.0.2", "not an id; rm -rf /\n"],
		]) {
			mkdirSync(join(root, "opt/releases", String(version), "app/icloud"), {
				recursive: true,
			});
			writeFileSync(
				join(root, "opt/releases", String(version), "app/icloud/IMAGE_ID"),
				String(text),
			);
		}
		expect(run(root, me, "neo_icloud_image_ids").out).toBe(`${ID}\n`);
	});

	test("no release recorded an ID is no ID, and no failure", () => {
		const root = mkdtempSync(join(base, "noids-"));
		expect(run(root, me, "neo_icloud_image_ids").out).toBe("");
	});
});

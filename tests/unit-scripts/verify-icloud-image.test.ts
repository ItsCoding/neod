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
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh on the iCloud worker's image: the installed release's image has to be in Docker, and the image of a kept release is
// either there or said (a rollback target without its worker). The functions are cut out of verify.sh; Docker is the fake of
// bin/fake-icloud-docker.
const verify = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "verify.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		verify,
	);
	if (!m) throw new Error(`${name} is not in verify.sh`);
	return m[0];
}

const FAKE = join(import.meta.dirname, "bin", "fake-icloud-docker");
const base = mkdtempSync(join(tmpdir(), "neo-verify-icloud-image-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const id = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;

/** What the last call asked of Docker. */
let dockerLog = "";

/** `releases`: folder to the recorded ID (null: no file); `images`: IDs Docker has; `current` is a link to a folder. */
function verifyImage(
	releases: Record<string, string | null>,
	current: string,
	images: string[],
	worker: "icloud" | "takeout" = "icloud",
) {
	const root = mkdtempSync(join(base, "case-"));
	for (const [version, recorded] of Object.entries(releases)) {
		const dir = join(root, "opt/releases", version, "app", worker);
		mkdirSync(dir, { recursive: true });
		if (recorded) writeFileSync(join(dir, "IMAGE_ID"), `${recorded}\n`);
	}
	mkdirSync(join(root, "opt"), { recursive: true });
	symlinkSync(`releases/${current}`, join(root, "opt/current"));
	const state = join(root, "state");
	mkdirSync(state);
	writeFileSync(
		join(state, "images"),
		images.map((i) => `${i} - -\n`).join(""),
	);
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "docker"),
		`#!/bin/sh\nexec '${TEST_BASH}' '${FAKE}' "$@"\n`,
		{ mode: 0o755 },
	);
	const script = [
		"PASSED=0 FAILED=0",
		`export PATH='${bin}':$PATH FAKE_ICLOUD_DIR='${state}'`,
		`NEO_OPT='${root}/opt'`,
		fn("pass"),
		fn("fail"),
		fn("warn_check"),
		fn("info"),
		fn("check"),
		fn("worker_image_exists"),
		fn("worker_image_verify"),
		fn("icloud_image_verify"),
		fn("takeout_image_verify"),
		`${worker}_image_verify`,
		'echo "failed=$FAILED"',
	].join("\n");
	const run = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(run.stderr).toBe("");
	try {
		dockerLog = readFileSync(join(state, "docker.log"), "utf8");
	} catch {
		dockerLog = "";
	}
	return run.stdout.split("\n").filter(Boolean);
}

describe("verify.sh: the iCloud worker's image", () => {
	test("passes when the image of this release and of a kept release are there", () => {
		const out = verifyImage({ "2.0.0": id(2), "1.0.0": id(1) }, "2.0.0", [
			id(1),
			id(2),
		]);
		expect(out).toEqual([
			expect.stringMatching(/^PASS .*of this release exists/),
			expect.stringMatching(/^PASS .*kept release 1\.0\.0 exists/),
			"failed=0",
		]);
	});

	test("fails when the image of this release is gone", () => {
		const out = verifyImage({ "2.0.0": id(2) }, "2.0.0", []);
		expect(out[0]).toMatch(/^FAIL .*of this release/);
		expect(out.at(-1)).toBe("failed=1");
	});

	test("only says so when a rollback target has lost its image", () => {
		const out = verifyImage({ "2.0.0": id(2), "1.0.0": id(1) }, "2.0.0", [
			id(2),
		]);
		expect(out[1]).toMatch(
			/^INFO .*kept release 1\.0\.0 is gone.*rollback.*installer/,
		);
		expect(out.at(-1)).toBe("failed=0");
	});

	test("a file that holds no image ID is never given to docker", () => {
		const out = verifyImage({ "2.0.0": "../../etc/passwd" }, "2.0.0", []);
		expect(out[0]).toMatch(/^FAIL .*of this release/);
		expect(dockerLog).toBe("");
	});

	test("warns, and does not fail, when the build could not run at the install", () => {
		const out = verifyImage({ "2.0.0": null, "1.0.0": id(1) }, "2.0.0", [
			id(1),
		]);
		expect(out[0]).toMatch(/^WARN .*no iCloud worker image yet/);
		expect(out.at(-1)).toBe("failed=0");
	});
});

describe("verify.sh: the Google Photos import worker's image", () => {
	test("passes when the image of this release and of a kept release are there", () => {
		const out = verifyImage(
			{ "2.0.0": id(2), "1.0.0": id(1) },
			"2.0.0",
			[id(1), id(2)],
			"takeout",
		);
		expect(out).toEqual([
			expect.stringMatching(
				/^PASS +the Google Photos import worker image of this release exists/,
			),
			expect.stringMatching(/^PASS .*kept release 1\.0\.0 exists/),
			"failed=0",
		]);
	});

	test("fails when the image of this release is gone", () => {
		const out = verifyImage({ "2.0.0": id(2) }, "2.0.0", [], "takeout");
		expect(out[0]).toMatch(
			/^FAIL .*Google Photos import worker image of this release/,
		);
		expect(out.at(-1)).toBe("failed=1");
	});

	test("warns, and does not fail, when the build could not run at the install", () => {
		const out = verifyImage({ "2.0.0": null }, "2.0.0", [], "takeout");
		expect(out[0]).toMatch(
			/^WARN .*no Google Photos import worker image yet.*first import/,
		);
		expect(out.at(-1)).toBe("failed=0");
	});

	test("says nothing for a release that does not ship the worker", () => {
		const out = verifyImage({}, "2.0.0", [], "takeout");
		expect(out).toEqual(["failed=0"]);
	});
});

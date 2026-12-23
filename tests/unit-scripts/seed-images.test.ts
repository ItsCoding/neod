import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// install/dev-target/seed-images.sh against a stand-in docker whose target has every image already, so nothing is pulled or loaded.

const SCRIPT = fileURLToPath(
	new URL("../../install/dev-target/seed-images.sh", import.meta.url),
);

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-seed-images-"));
	writeFileSync(
		join(dir, "docker"),
		'#!/bin/sh\ncase "$*" in *uname*) echo aarch64 ;; esac\n',
	);
	chmodSync(join(dir, "docker"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const seeded = (...args: string[]) => {
	const r = spawnSync("bash", [SCRIPT, "some-container", ...args], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
	});
	expect(r.status, r.stderr).toBe(0);
	return r.stdout.trim().split("\n");
};

describe("seed-images.sh", () => {
	test("loads every image of images.lock when none is named", () => {
		expect(seeded()).toEqual(
			["busybox", "registry", "restic", "postgres", "mariadb"].map(
				(name) => `${name}: cached`,
			),
		);
	});

	test("loads only the images that are named", () => {
		expect(seeded("busybox")).toEqual(["busybox: cached"]);
		expect(seeded("restic", "busybox")).toEqual([
			"busybox: cached",
			"restic: cached",
		]);
	});
});

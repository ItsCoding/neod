import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// What the release ships of the Google Photos import and how the state lock treats its folder.
const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("the binds of the state lock", () => {
	test("/srv/takeout is a bind, right after /srv/icloud", () => {
		const lines = read("install/state-lock/binds.list")
			.split("\n")
			.filter((l) => l.startsWith("dir "));
		expect(lines).toContain("dir /srv/takeout");
		expect(lines.indexOf("dir /srv/takeout")).toBe(
			lines.indexOf("dir /srv/icloud") + 1,
		);
	});
});

describe("the release tarball", () => {
	const required = read("install/release/verify-tarball.sh")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("app/takeout/"));

	test("checks that the worker's files ship, each of them there in the source", () => {
		expect(required).toContain("app/takeout/Dockerfile");
		expect(required).toContain("app/takeout/schema.json");
		expect(required).toContain("app/takeout/IMAGE_TAG");
		for (const path of required)
			expect(
				existsSync(
					join(root, path.replace("app/takeout", "apps/server/takeout")),
				),
				path,
			).toBe(true);
	});

	test("every file of the worker's folder is one the tarball check names, and none is a test", () => {
		// the pip-compile input is a build aid; only requirements.txt is used
		const files = readdirSync(join(root, "apps/server/takeout")).filter(
			(f) => f !== "requirements.in",
		);
		for (const file of files) {
			expect(file).not.toMatch(/^test/);
			expect(required, file).toContain(`app/takeout/${file}`);
		}
	});

	test("checks that no tests or caches ship in the worker's folder", () => {
		expect(read("install/release/verify-tarball.sh")).toMatch(
			/app\/takeout must not contain tests or __pycache__/,
		);
	});
});

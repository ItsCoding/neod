import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
	readFileSync(
		fileURLToPath(new URL(`../../${path}`, import.meta.url)),
		"utf8",
	);

// The agent that box 1 runs on a second box (apps/server/src/agent) is part of every release: it is built with the server and the
// release builder and the tarball check both insist on it.
describe("neo-agent in the release", () => {
	it("the release build stops when dist/agent/main.js is missing", () => {
		expect(read("install/release/Dockerfile")).toContain(
			"test -f /out/neo/app/dist/agent/main.js",
		);
	});

	it("verify-tarball requires it", () => {
		const text = read("install/release/verify-tarball.sh");
		const required = text.slice(
			text.indexOf("REQUIRED=("),
			text.indexOf("\n)"),
		);
		expect(required).toContain("app/dist/agent/main.js");
	});
});

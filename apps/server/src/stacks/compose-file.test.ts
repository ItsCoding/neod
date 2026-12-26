import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeComposeFile } from "./compose-file.js";

// The project folder is group `neo` writable and setgid, so that what a user of the server puts into it stays the group's.
describe("writeComposeFile", () => {
	let root: string;
	let umask: number;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "neo-compose-file-"));
		// the unit of a job runs with a tight umask
		umask = process.umask(0o077);
	});
	afterEach(() => {
		process.umask(umask);
		rmSync(root, { recursive: true, force: true });
	});

	const modeOf = (path: string) => statSync(path).mode & 0o7777;

	test("makes the project folder 2775 and the compose file 0664, whatever the umask", () => {
		const path = join(root, "web", "compose.yaml");
		writeComposeFile(path, "services: {}\n");
		expect(modeOf(join(root, "web"))).toBe(0o2775);
		expect(modeOf(path)).toBe(0o664);
	});

	test("gives a folder that is there already the setgid bit too", () => {
		mkdirSync(join(root, "web"), { mode: 0o700 });
		writeComposeFile(join(root, "web", "compose.yaml"), "services: {}\n");
		expect(modeOf(join(root, "web"))).toBe(0o2775);
	});
});

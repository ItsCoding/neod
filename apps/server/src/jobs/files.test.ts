import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	appendLog,
	jobDir,
	jobKeyDir,
	readLog,
	readParams,
	readPid,
	readProgress,
	readStatus,
	sweepJobSecrets,
	writeParams,
	writePid,
	writeProgress,
	writeStatus,
} from "./files.js";

const ID = "abcdef012345";
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-jobfiles-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("job files", () => {
	test("the directory is 0700 and the files 0600", () => {
		writeParams(root, ID, { a: 1 });
		writeProgress(root, ID, { progress: 5, message: "m", steps: [] });
		writeStatus(root, ID, { state: "succeeded", message: "", result: null });
		appendLog(root, ID, "line");
		writePid(root, ID, 4242, "99");
		expect(statSync(jobDir(root, ID)).mode & 0o777).toBe(0o700);
		for (const name of ["params.json", "progress", "status", "log", "pid"]) {
			expect(statSync(join(root, ID, name)).mode & 0o777, name).toBe(0o600);
		}
	});

	test("params round-trip", () => {
		writeParams(root, ID, { name: "a.iso", sizes: [1, 2] });
		expect(readParams(root, ID)).toEqual({ name: "a.iso", sizes: [1, 2] });
	});

	test("progress is replaced atomically and leaves no temporary file", () => {
		writeProgress(root, ID, { progress: 1, message: "a", steps: [] });
		writeProgress(root, ID, {
			progress: null,
			message: "b",
			steps: [{ label: "x", state: "running" }],
		});
		expect(readProgress(root, ID)).toEqual({
			progress: null,
			message: "b",
			steps: [{ label: "x", state: "running" }],
		});
		expect(readdirSync(join(root, ID))).toEqual(["progress"]);
	});

	test("status is written once; the first writer wins", () => {
		expect(
			writeStatus(root, ID, {
				state: "failed",
				message: "cancelled",
				result: null,
			}),
		).toBe(true);
		expect(
			writeStatus(root, ID, {
				state: "succeeded",
				message: "late",
				result: { a: 1 },
			}),
		).toBe(false);
		expect(readStatus(root, ID)).toEqual({
			state: "failed",
			message: "cancelled",
			result: null,
		});
		expect(readdirSync(join(root, ID))).toEqual(["status"]);
	});

	test("a missing, torn or foreign file reads as null", () => {
		expect(readProgress(root, ID)).toBeNull();
		expect(readStatus(root, ID)).toBeNull();
		expect(readPid(root, ID)).toBeNull();
		writeParams(root, ID, {});
		writeFileSync(join(root, ID, "progress"), '{"progress": 5, "mess');
		writeFileSync(join(root, ID, "status"), '{"state":"exploded"}');
		writeFileSync(join(root, ID, "pid"), "not a pid");
		expect(readProgress(root, ID)).toBeNull();
		expect(readStatus(root, ID)).toBeNull();
		expect(readPid(root, ID)).toBeNull();
	});

	test("pid keeps the start time", () => {
		writePid(root, ID, 4242, "123456");
		expect(readPid(root, ID)).toEqual({ pid: 4242, startTime: "123456" });
		writePid(root, ID, 4243, null);
		expect(readPid(root, ID)).toEqual({ pid: 4243, startTime: null });
	});

	test("the log is appended and redacted", () => {
		appendLog(root, ID, "one");
		appendLog(root, ID, "Authorization: Bearer abcdefgh12345678");
		expect(readLog(root, ID)).toBe("one\nAuthorization: [redacted]\n");
	});

	test.each([
		"../etc",
		"a/b",
		"ABCDEFGHIJKL",
		"short",
		"abcdef01234/",
		"",
		"abcdef0123456",
	])("id %j never becomes a path", (id) => {
		expect(() => jobDir(root, id)).toThrow();
		expect(() => writeParams(root, id, {})).toThrow();
		expect(() => appendLog(root, id, "x")).toThrow();
		expect(() => readStatus(root, id)).toThrow();
	});
});

describe("where a job keeps the key of its boxes", () => {
	test("in the unit's runtime directory (memory, gone with the unit) when systemd made one", () => {
		expect(
			jobKeyDir(root, ID, { RUNTIME_DIRECTORY: "/run/neo-job-abcdef012345" }),
		).toBe("/run/neo-job-abcdef012345");
	});

	test("else in the job's own folder, never in a shared one", () => {
		expect(jobKeyDir(root, ID, {})).toBe(jobDir(root, ID));
		// a value that is not an absolute path is not trusted
		expect(jobKeyDir(root, ID, { RUNTIME_DIRECTORY: "relative" })).toBe(
			jobDir(root, ID),
		);
	});
});

describe("what a killed job leaves", () => {
	test.each(["restic.password", "firmware.key", "first-user.json"])(
		"%s, which nobody read (a power cut), goes, and so does its half-written file",
		(name) => {
			writeStatus(root, ID, {
				state: "failed",
				message: "",
				result: null,
			});
			for (const file of [name, `${name}.new`])
				writeFileSync(join(jobDir(root, ID), file), "x", { mode: 0o600 });
			sweepJobSecrets(root, ID);
			expect(readdirSync(jobDir(root, ID))).toEqual(["status"]);
		},
	);

	test("the folder with restic's env file (the repository password) is removed, the rest stays", () => {
		writeStatus(root, ID, { state: "failed", message: "", result: null });
		const dir = join(jobDir(root, ID), "restic-Ab12Cd");
		mkdirSync(dir, { mode: 0o700 });
		writeFileSync(join(dir, "restic.env"), "RESTIC_PASSWORD=x\n");
		sweepJobSecrets(root, ID);
		expect(readdirSync(jobDir(root, ID))).toEqual(["status"]);
	});
});

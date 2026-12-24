import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

const SCRIPT = join(
	import.meta.dirname,
	"../../scripts/ci-real-host-durations.mjs",
);
const made: string[] = [];
afterAll(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A copy of the script beside a list of its own, run with a `gh` that answers every call with `answer`. */
function refresh(answer: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "neo-ci-durations-"));
	made.push(dir);
	for (const folder of ["scripts", "tests/integration-real", "bin"])
		mkdirSync(join(dir, folder), { recursive: true });
	const script = join(dir, "scripts/durations.mjs");
	const list = join(dir, "tests/integration-real/file-seconds.json");
	copyFileSync(SCRIPT, script);
	writeFileSync(list, '{ "kept.test.ts": 12 }\n');
	writeFileSync(join(dir, "answer.json"), JSON.stringify(answer));
	const gh = join(dir, "bin/gh");
	writeFileSync(gh, `#!/bin/sh\ncat '${join(dir, "answer.json")}'\n`);
	chmodSync(gh, 0o755);
	const run = spawnSync(process.execPath, [script, "1"], {
		encoding: "utf8",
		env: { PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` },
	});
	return { run, list: readFileSync(list, "utf8") };
}

describe("ci-real-host-durations", () => {
	test("runs without real-host jobs are refused, and the list stays as it is", () => {
		const { run, list } = refresh({ jobs: [{ id: 1, name: "Unit tests" }] });
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain("no real-host test file");
		expect(list).toBe('{ "kept.test.ts": 12 }\n');
	});
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	STEP_RECORD_PATTERN,
	stepOf,
} from "../../apps/server/src/helper/preboot.js";
import {
	PB_CONF,
	PB_DIR,
	PB_ESP_JOURNAL,
	PB_REENCRYPT_FILE,
	PB_RUN,
	PB_STATE,
} from "../../apps/server/src/preboot/paths.js";

// The shell side (install/preboot) and the server side (apps/server/src) of the encryption name the same files and the same steps. These
// tests read both and compare, so that a rename on one side is a red test and not a host that shows nothing.

const REPO = process.cwd();
const read = (rel: string) => readFileSync(join(REPO, rel), "utf8");
const shVar = (text: string, name: string): string | undefined =>
	new RegExp(`^${name}=(\\S+)$`, "m").exec(text)?.[1];

describe("the fixed paths", () => {
	const lib = read("install/preboot/lib.sh");
	test.each([
		["PB_CONF", PB_CONF],
		["PB_DIR", PB_DIR],
		["PB_RUN", PB_RUN],
		["PB_STATE", PB_STATE],
		["PB_ESP_JOURNAL", PB_ESP_JOURNAL],
	])("%s is the same in lib.sh and in paths.ts", (name, ts) => {
		expect(shVar(lib, name)).toBe(ts);
	});

	test("the progress file of the pass is where reencrypt-run.sh writes it", () => {
		const run = read("install/preboot/reencrypt-run.sh");
		expect(run).toContain('p "$PB_RUN/reencrypt.json"');
		expect(PB_REENCRYPT_FILE).toBe(`${PB_RUN}/reencrypt.json`);
		expect(run).toContain('p "$PB_STATE/reencrypt.last.json"');
	});

	test("the recovery key, its unseen marker and the header-backup marker are where the shell writes them", () => {
		const run = read("install/preboot/reencrypt-run.sh");
		const move = read("install/tools/system-move/boot-lib.sh");
		expect(run).toContain(
			"RR_HEADER_PENDING=/var/lib/neo/header-backup.pending",
		);
		for (const text of [run, move]) {
			expect(text).toContain("recovery-key.unseen");
			expect(text).toContain("header-backup.pending");
		}
		expect(move).toContain('d="$root/etc/neo/preboot/recovery"');
		expect(run).toContain("/etc/neo/preboot/recovery");
		const helper = read("apps/server/src/helper/preboot.ts");
		expect(helper).toContain('recovery("recovery-key")');
		expect(helper).toContain('recovery("recovery-key.unseen")');
		expect(read("apps/server/src/statelock/header-list.ts")).toContain(
			"header-backup.pending",
		);
	});
});

describe("the steps of the step record", () => {
	const header = read("install/preboot/inplace-journal.sh");
	const steps = new Set(
		header
			.split("\n")
			.filter(
				(l) => /^#\s+(split|encrypt)-/.test(l) || l.startsWith("# Steps:"),
			)
			.join(" ")
			.match(/(?:split|encrypt)-[a-z]+/g),
	);

	test("the shell names the eleven steps", () => {
		expect([...steps].sort()).toEqual(
			[
				"encrypt-finished",
				"encrypt-initializing",
				"encrypt-refused",
				"encrypt-requested",
				"encrypt-running",
				"split-done",
				"split-finished",
				"split-partitioning",
				"split-refused",
				"split-requested",
				"split-resizing",
			].sort(),
		);
	});

	test("every step the server or the web app tests for is a step the shell writes, and the step pattern of the helper accepts all of them", () => {
		const named = new Set<string>();
		for (const f of [
			"apps/server/src/preboot-host/attention.ts",
			"apps/server/src/statelock/recovery-host.ts",
			"apps/web/src/features/settings/EncryptionCard.tsx",
			"packages/shared/src/preboot.ts",
			"packages/host/src/mock/preboot.ts",
		])
			for (const m of read(f).matchAll(
				/"((?:split|encrypt)-(?:requested|resizing|partitioning|done|finished|refused|initializing|running))"/g,
			))
				named.add(m[1] as string);
		expect(named.size).toBeGreaterThan(3);
		for (const step of named) expect(steps.has(step), step).toBe(true);
		// the helper's own reader, not a copy of its pattern
		for (const step of steps) {
			expect(stepOf(`{"step":"${step}"}`), step).toBe(step);
			expect(
				STEP_RECORD_PATTERN.exec(`{"version":1,"step":"${step}","at":1}`)?.[1],
			).toBe(step);
		}
	});
});

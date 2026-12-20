import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// Pieces of the QEMU harness that the proof depends on (E3c, review 15, N5 and N8). The guest scripts run in a Debian VM; here only what they read and write.
const QEMU = join(
	import.meta.dirname,
	"..",
	"..",
	"install",
	"tools",
	"state-lock",
	"qemu",
);
const read = (rel: string) => readFileSync(join(QEMU, rel), "utf8");
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("the raw scan writes its hit list to /run (review 15, N8)", () => {
	// The scan runs on a LOCKED host: /var/tmp is the root's own folder on the disk being read, so a list of names in it would sit in the scanned file system
	// (it could add hits, never hide one). /run is tmpfs.
	test.each(["guest/name-scan.sh", "guest/classify-hits.sh"])(
		"%s writes nowhere below /var/tmp",
		(file) => {
			const code = read(file)
				.split("\n")
				.filter((l) => !l.trim().startsWith("#"))
				.join("\n");
			expect(code).not.toContain("/var/tmp");
			expect(code).toContain("/run/");
		},
	);
});

describe("scan-locked.sh runs the scan on a locked host (E3c: a locked host has no /home/user)", () => {
	// The first E3c run of the scan on the second conversion's disk uploaded to /home/user, which a locked host does not have, and waited 9000 s for a log that could not be made.
	const code = read("scan-locked.sh")
		.split("\n")
		.filter((l) => !l.trim().startsWith("#"))
		.join("\n");
	test("the script and the log live in /run, never in /home/user or /var/tmp", () => {
		expect(code).not.toContain("/home/user");
		expect(code).not.toContain("/var/tmp");
		expect(code).toContain("/run/name-scan-full.sh");
		expect(code).toContain("/run/$log.log");
		// /run is root's: the redirect into the log must happen inside sudo (a plain `sudo cmd > /run/x` failed with Permission denied on the first try)
		expect(code).toContain("sudo bash -c 'nohup bash /run/name-scan-full.sh");
	});
	test("the e3c-e stage script uses it instead of a /home/user log", () => {
		expect(read("e3c-e.sh")).toContain("scan-locked.sh");
		expect(read("e3c-e.sh")).not.toContain("/home/user/name-scan");
	});
});

describe("guest/luks-uuid.sh reads the UUID of the neo-state partition (review 15, N5)", () => {
	// The run script of the step-5 cut asked `cryptsetup luksUUID $(...)` through ssh, the quoting emptied the argument and the log held "requires <device>": the
	// UUID of the second volume was never recorded, and item 147 named one anyway. The script now finds the device itself and prints LUKS_UUID=.
	function run(opts: { label: string; uuid: string }) {
		const dir = mkdtempSync(join(tmpdir(), "neo-luksuuid-"));
		dirs.push(dir);
		const bin = join(dir, "bin");
		mkdirSync(bin);
		const stub = (name: string, body: string) => {
			writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		};
		stub(
			"lsblk",
			`printf '/dev/sda1 \\n/dev/sda2 \\n/dev/sda3 ${opts.label}\\n'`,
		);
		// like the real tool: no device, no answer
		stub(
			"cryptsetup",
			`[ "$1" = luksUUID ] && [ -n "$2" ] && echo ${opts.uuid} || { echo "cryptsetup: luksUUID: requires <device> as arguments" >&2; exit 1; }`,
		);
		const script = `${readFileSync(join(QEMU, "guest/checklib.sh"), "utf8")}\n${read("guest/luks-uuid.sh")}`;
		const r = spawnSync(TEST_BASH, ["-c", script], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		});
		return `${r.stdout}${r.stderr}`;
	}
	test("prints the UUID of the labelled partition", () => {
		const out = run({
			label: "neo-state",
			uuid: "4f01dae7-dc14-41fd-a221-417f395b33c3",
		});
		expect(out).toContain("LUKS_UUID=4f01dae7-dc14-41fd-a221-417f395b33c3");
		expect(out).toContain("CHECK INFO 147");
		expect(out).not.toContain("requires <device>");
	});
	test("a disk without the partition is a FAIL, not an empty UUID", () => {
		const out = run({ label: "other", uuid: "x" });
		expect(out).toContain("CHECK FAIL 147");
		expect(out).not.toContain("LUKS_UUID=");
	});
	test("the stick script reads the stopped volume's UUID from luksDump", () => {
		const text = read("scripts/after-cut5.txt");
		expect(text).toContain("OLD_LUKS_UUID=");
		expect(text).toContain("luksDump");
		expect(text).not.toMatch(/luksUUID \$\{SSD\}3 \|/);
	});
});

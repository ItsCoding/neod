import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// `neo box leave` (install/bin/neo): on a box, root deletes the two key files of the panel. The script is run with its
// /etc/neo paths pointed at a temporary folder and a stand-in `id`, so nothing outside the test is touched.

const script = readFileSync(
	fileURLToPath(new URL("../../install/bin/neo", import.meta.url)),
	"utf8",
);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-leave-"));
	mkdirSync(join(dir, "etc", "neo", "ssh"), { recursive: true });
	mkdirSync(join(dir, "bin"));
	for (const name of [
		"agent.keys",
		"terminal.keys",
		"terminal.keys.off",
		"keep.txt",
	])
		writeFileSync(join(dir, "etc", "neo", "ssh", name), "x\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], o: { uid: number }) {
	const bin = join(dir, "bin", "id");
	writeFileSync(bin, `#!/bin/sh\necho ${o.uid}\n`);
	chmodSync(bin, 0o755);
	const file = join(dir, "neo");
	writeFileSync(file, script.replaceAll("/etc/neo", `${dir}/etc/neo`));
	return spawnSync("bash", [file, ...args], {
		encoding: "utf8",
		env: { PATH: `${dir}/bin:/usr/bin:/bin` },
	});
}

const keys = (name: string) => join(dir, "etc", "neo", "ssh", name);

describe("neo box leave", () => {
	test("as root on a box deletes the two key files and nothing else", () => {
		writeFileSync(join(dir, "etc", "neo", "neo.env"), "NEO_ROLE=worker\n");
		const r = run(["box", "leave"], { uid: 0 });
		expect(r.status).toBe(0);
		expect(existsSync(keys("agent.keys"))).toBe(false);
		expect(existsSync(keys("terminal.keys"))).toBe(false);
		// the terminal key kept aside by the switch goes too
		expect(existsSync(keys("terminal.keys.off"))).toBe(false);
		expect(existsSync(keys("keep.txt"))).toBe(true);
		expect(r.stdout).toContain("can no longer reach this host");
	});

	test("on a panel it does nothing and says so", () => {
		writeFileSync(join(dir, "etc", "neo", "neo.env"), "NEO_PORT=8080\n");
		const r = run(["box", "leave"], { uid: 0 });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not a box");
		expect(existsSync(keys("agent.keys"))).toBe(true);
	});

	test("without root it asks for sudo and does nothing", () => {
		writeFileSync(join(dir, "etc", "neo", "neo.env"), "NEO_ROLE=worker\n");
		const r = run(["box", "leave"], { uid: 1000 });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("sudo neo box leave");
		expect(existsSync(keys("agent.keys"))).toBe(true);
	});

	test("a second run is fine", () => {
		writeFileSync(join(dir, "etc", "neo", "neo.env"), "NEO_ROLE=worker\n");
		run(["box", "leave"], { uid: 0 });
		expect(run(["box", "leave"], { uid: 0 }).status).toBe(0);
	});
});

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
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

// Who runs `neo disks ...` (install/bin/neo): the two commands that handle a key run as root, everything else as neo. `id`, `node`
// and `runuser` are stand-ins that only note how they were called.

const script = readFileSync(
	fileURLToPath(new URL("../../install/bin/neo", import.meta.url)),
	"utf8",
);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-disks-"));
	mkdirSync(join(dir, "bin"));
	mkdirSync(join(dir, "opt/neo/node/bin"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tool = (path: string, body: string) => {
	writeFileSync(join(dir, path), `#!/bin/sh\n${body}\n`);
	chmodSync(join(dir, path), 0o755);
};

function run(
	args: string[],
	o: { uid?: number; node?: number; fits?: number } = {},
) {
	const log = join(dir, "log");
	writeFileSync(log, "");
	tool("bin/id", `echo ${o.uid ?? 0}`);
	tool(
		"bin/runuser",
		`shift 3; shift; echo "neo: $*" >>'${log}'
[ "$2" != fits ] || { echo "not=x"; exit ${o.fits ?? 0}; }`,
	);
	tool(
		"opt/neo/node/bin/node",
		`shift 2; echo "root: $*" >>'${log}'; exit ${o.node ?? 0}`,
	);
	const file = join(dir, "neo");
	writeFileSync(file, script.replaceAll("/opt/neo", `${dir}/opt/neo`));
	const r = spawnSync("bash", [file, ...args], {
		encoding: "utf8",
		env: { PATH: `${dir}/bin:/usr/bin:/bin` },
	});
	return {
		status: r.status,
		log: readFileSync(log, "utf8").split("\n").filter(Boolean),
	};
}

test("use-again: whether the disk fits as neo, the key as root, then the disk as neo", () => {
	expect(run(["disks", "use-again", "disk1", "/dev/sdb1"])).toEqual({
		status: 0,
		log: [
			"neo: disks fits disk1 /dev/sdb1",
			"root: disks use-again disk1 /dev/sdb1 not=x",
			"neo: disks connect disk1 /dev/sdb1",
		],
	});
});

test("use-again: nothing is connected when the key was refused", () => {
	expect(
		run(["disks", "use-again", "disk1", "/dev/sdb1"], { node: 1 }),
	).toEqual({
		status: 1,
		log: [
			"neo: disks fits disk1 /dev/sdb1",
			"root: disks use-again disk1 /dev/sdb1 not=x",
		],
	});
});

test("use-again: root does nothing for a disk that does not fit", () => {
	expect(
		run(["disks", "use-again", "disk1", "/dev/sdb1"], { fits: 1 }),
	).toEqual({ status: 1, log: ["neo: disks fits disk1 /dev/sdb1"] });
});

test("recovery-key and read-header run as root alone, the other commands as neo", () => {
	expect(run(["disks", "read-header", "/tmp/copy", "/tmp/new"]).log).toEqual([
		"root: disks read-header /tmp/copy /tmp/new",
	]);
	expect(run(["disks", "header-backup", "disk1"]).log).toEqual([
		"neo: disks header-backup disk1",
	]);
	expect(run(["disks", "recovery-key", "disk1"]).log).toEqual([
		"root: disks recovery-key disk1",
	]);
	expect(run(["disks", "forget", "disk1"]).log).toEqual([
		"neo: disks forget disk1",
	]);
});

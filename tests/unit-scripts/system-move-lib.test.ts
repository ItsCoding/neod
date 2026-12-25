import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	type Move,
	moveHost,
	NEW,
	NEW_BYTES,
	NEW_SERIAL,
	OLD,
	OLD_SERIAL,
} from "./system-move-fixture.js";
import { TEST_BASH } from "./test-bash.js";

// install/tools/system-move/{move.sh,lib.sh}: the record file, the identity of a disk, the layout, `devices` and `status`.

let m: Move;
afterEach(() => m?.cleanup());

/** lib.sh functions against the stand-ins */
function lib(body: string, env: Record<string, string> = {}) {
	const h = m.h;
	const script = `set -euo pipefail\n. "${join(h.install, "preboot/lib.sh")}"\n. "${join(h.install, "tools/system-move/lib.sh")}"\nmove_refuse_overrides\n${body}\n`;
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: {
			PATH: `${h.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			HOME: h.base,
			NEO_CONV_TESTING: "1",
			NEO_CONV_ROOT: h.root,
			NEO_CONV_NOW: "1766300000",
			STUB_STATE: h.state,
			...env,
		},
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("the promises of every command", () => {
	test("refuses on a Mac", () => {
		m = moveHost();
		m.h.set("uname", "Darwin");
		const r = m.run(["status"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("only on Linux");
	});

	test("refuses as anything but root", () => {
		m = moveHost();
		m.h.set("uid", "1000");
		const r = m.run(["devices"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("run as root");
	});

	test("refuses a NEO_MOVE_* variable unless NEO_CONV_TESTING=1", () => {
		m = moveHost();
		const r = m.run(["status"], [], {
			NEO_CONV_TESTING: undefined,
			NEO_CONV_ROOT: undefined,
			NEO_CONV_POLL_SECONDS: undefined,
			NEO_CONV_VM_WAIT_SECONDS: undefined,
			NEO_MOVE_RESERVE_GIB: "8",
		});
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("NEO_MOVE_RESERVE_GIB is set");
	});

	test("refuses a NEO_CONV_* variable unless NEO_CONV_TESTING=1", () => {
		m = moveHost();
		const r = m.run(["status"], [], {
			NEO_CONV_TESTING: undefined,
			NEO_CONV_ROOT: undefined,
			NEO_CONV_POLL_SECONDS: "1",
			NEO_CONV_VM_WAIT_SECONDS: undefined,
		});
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("NEO_CONV_POLL_SECONDS is set");
	});

	test("an unknown command prints the usage", () => {
		m = moveHost();
		const r = m.run(["frobnicate"]);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("usage: move.sh");
	});
});

describe("move_layout", () => {
	test("953.9 GiB: ESP 1 MiB..1025 MiB, boot 2048 MiB, root to the end minus 48 GiB (both modes)", () => {
		m = moveHost();
		for (const mode of ["encrypted", "plain"]) {
			const r = lib(`move_layout ${NEW_BYTES} ${mode}`);
			expect(r.status, r.stderr).toBe(0);
			expect(r.stdout).toBe("1 1024\n1025 2048\n3073 924537\n");
		}
	});

	test("the reserve and the boot size follow the test switches, and a disk that is too small is refused", () => {
		m = moveHost();
		const r = lib(`move_layout ${40 * 1024 ** 3} plain`, {
			NEO_MOVE_RESERVE_GIB: "4",
		});
		expect(r.stdout).toBe("1 1024\n1025 2048\n3073 33791\n");
		const small = lib(`move_layout ${60 * 1024 ** 3} plain`);
		expect(small.status).toBe(1);
		expect(small.stderr).toContain("too small");
	});

	test("the sfdisk script has three partitions in sectors, with their labels and types", () => {
		m = moveHost();
		const r = lib(`move_sfdisk_script "$(move_layout ${NEW_BYTES} plain)"`);
		expect(r.stdout).toBe(
			[
				"label: gpt",
				'start=2048, size=2097152, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="neo-efi"',
				'start=2099200, size=4194304, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="neo-boot"',
				'start=6293504, size=1893451776, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="neo-root"',
				"",
			].join("\n"),
		);
	});
});

describe("the record", () => {
	const SRC = "/dev/sda|NEOSSD000001|M.2 SSD|aaaa-0|512110190592|p1,p2";
	const TGT =
		"/dev/nvme0n1|NEOMOVE000002|NVMe SSD|bbbb-0|1024209543168|q1,q2,q3";
	const rec = () => join(m.h.root, "etc/neo/system-move.json");

	test("writes the fixed format, 0644, with no .new left, and move_record_get reads it back", () => {
		m = moveHost();
		const w = lib(
			`move_record_write "${m.h.root}" source preparing encrypted "${SRC}" "${TGT}"`,
		);
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(`${rec()}.new`)).toBe(false);
		expect(statSync(rec()).mode & 0o777).toBe(0o644);
		const text = readFileSync(rec(), "utf8");
		expect(text).toContain('"version": 1');
		expect(text).toContain('"startedAt": 1766300000000');
		expect(text).toContain('"cutoverAt": null');
		expect(text).toContain(
			'"source": { "path": "/dev/sda", "serial": "NEOSSD000001", "model": "M.2 SSD", "tableId": "aaaa-0", "sizeBytes": 512110190592, "partUuids": ["p1", "p2"] }',
		);
		const get = (k: string) => m.record(k);
		expect(get("role")).toBe("source");
		expect(get("state")).toBe("preparing");
		expect(get("mode")).toBe("encrypted");
		expect(get("startedAt")).toBe("1766300000000");
		expect(get("cutoverAt")).toBe("");
		expect(get("source.serial")).toBe("NEOSSD000001");
		expect(get("source.model")).toBe("M.2 SSD");
		expect(get("target.tableId")).toBe("bbbb-0");
		expect(get("target.sizeBytes")).toBe("1024209543168");
		expect(get("target.partUuids")).toBe("q1,q2,q3");
		expect(get("target.nothing")).toBe("");
	});

	test("an update keeps startedAt and takes the timestamps", () => {
		m = moveHost();
		lib(
			`move_record_write "${m.h.root}" source preparing plain "${SRC}" "${TGT}"`,
		);
		const w = lib(
			`move_record_write "${m.h.root}" target trial plain "${SRC}" "${TGT}" 1766400000000 "" 1767000000000`,
			{ NEO_CONV_NOW: "1799999999" },
		);
		expect(w.status, w.stderr).toBe(0);
		expect(m.record("startedAt")).toBe("1766300000000");
		expect(m.record("cutoverAt")).toBe("1766400000000");
		expect(m.record("finishedAt")).toBe("");
		expect(m.record("keepUntil")).toBe("1767000000000");
	});

	test("a value with a quote or a newline, an unknown role/state and a number that is not one are refused", () => {
		m = moveHost();
		const bad = (src: string) =>
			lib(
				`move_record_write "${m.h.root}" source preparing plain "${src}" "${TGT}"`,
			);
		expect(bad("/dev/sda|NEO'X|M|t|1|p").status).toBe(1);
		expect(bad("/dev/sda|NEOX|M\nx|t|1|p").status).toBe(1);
		const state = lib(
			`move_record_write "${m.h.root}" source kept plain "${SRC}" "${TGT}"`,
		);
		expect(state.status).toBe(1);
		expect(state.stderr).toContain("cannot hold the role/state source/kept");
		const num = lib(
			`move_record_write "${m.h.root}" source preparing plain "${SRC}" "${TGT}" abc`,
		);
		expect(num.status).toBe(1);
		expect(existsSync(rec())).toBe(false);
	});

	test("move_disk_matches needs serial AND table id; a /dev name swap does not matter", () => {
		m = moveHost();
		// the record names the new disk by serial and table id
		const h = m.h;
		const id = lib(`move_disk_identity ${OLD}`);
		expect(id.stdout).toBe(
			"NEOSSD000001|M.2 SSD|aaaaaaaa-0000-4000-8000-000000000000|512110190592|aaaaaaaa-0000-4000-8000-000000000001,aaaaaaaa-0000-4000-8000-000000000002",
		);
		lib(
			`move_record_write "${h.root}" source preparing plain "${OLD}|${id.stdout}" "${NEW}|NEOMOVE000002|NVMe SSD||1024209543168|"`,
		);
		const yes = lib(`move_disk_matches ${OLD} "${rec()}" source && echo match`);
		expect(yes.stdout).toBe("match\n");
		// a different table id on the same serial: no match
		h.set("lsblk/sda.PTUUID", "ffffffff-0000-4000-8000-000000000000");
		const no = lib(
			`move_disk_matches ${OLD} "${rec()}" source && echo match || echo no`,
		);
		expect(no.stdout).toBe("no\n");
		// the record of the target has no table id yet (the pre-record): only "pre" accepts the serial alone
		const pre = lib(
			`move_disk_matches ${NEW} "${rec()}" target pre && echo match || echo no`,
		);
		expect(pre.stdout).toBe("match\n");
		const strict = lib(
			`move_disk_matches ${NEW} "${rec()}" target && echo match || echo no`,
		);
		expect(strict.stdout).toBe("no\n");
	});

	test("move_disk_identity dies for a disk without serial", () => {
		m = moveHost();
		m.h.set("lsblk/nvme0n1.SERIAL", "");
		const r = lib(`move_disk_identity ${NEW}`);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("reports no serial");
	});
});

describe("devices and status", () => {
	test("devices lists the disks (read only)", () => {
		m = moveHost();
		const r = m.run(["devices"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("listing");
		expect(
			m
				.writes()
				.filter(
					(c) =>
						!c.startsWith("uname") &&
						!c.startsWith("id ") &&
						!c.startsWith("lsblk"),
				),
		).toEqual([]);
	});

	test("status without a record says 'no move started' and names the first command", () => {
		m = moveHost();
		const r = m.run(["status"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("no move started");
		expect(r.stdout).toContain("move.sh check --from");
	});

	const write = (role: string, state: string, extra = "") => {
		const id = lib(`move_disk_identity ${OLD}`).stdout;
		const tid = lib(`move_disk_identity ${NEW}`).stdout;
		const w = lib(
			`move_record_write "${m.h.root}" ${role} ${state} plain "${OLD}|${id}" "${NEW}|${tid}" ${extra}`,
		);
		expect(w.status, w.stderr).toBe(0);
	};

	// every row of the next-step table
	const ROWS: [string, string, string, string][] = [
		["source", "preparing", "old", "move.sh copy"],
		["source", "copied", "old", "move.sh cutover"],
		["source", "superseded", "old", "move.sh boot-new"],
		["source", "way-back", "old", "move.sh prepare --redo"],
		["target", "trial", "new", "a reboot returns to the old disk"],
		["target", "kept", "new", "Erase the old system disk"],
		["target", "erased", "new", "done"],
	];
	test.each(ROWS)("%s/%s: the next step", (role, state, disk, next) => {
		m = moveHost();
		write(role, state);
		// the disk that / is on matches the record's disk of this role
		if (role === "target") {
			m.h.set("findmnt/SOURCE_", "/dev/nvme0n1p3");
			m.h.set("lsblk/nvme0n1p3.PKNAME", "nvme0n1");
			m.h.set("lsblk/nvme0n1p3.TYPE", "part");
		}
		const r = m.run(["status"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(`runs on the ${disk} disk`);
		expect(r.stdout).toContain(next);
		expect(r.stderr).not.toContain("is not the");
	});

	test("status warns when the disk that / is on is not the one of the record", () => {
		m = moveHost();
		write("source", "preparing");
		m.h.set("lsblk/sda.PTUUID", "ffffffff-0000-4000-8000-000000000000");
		const r = m.run(["status"]);
		expect(r.stderr).toContain("is not the source disk of the record");
	});

	test("status shows the keep date", () => {
		m = moveHost();
		write("target", "kept", "1766300000000 1766300000000 1766904800000");
		m.h.set("findmnt/SOURCE_", "/dev/nvme0n1p3");
		m.h.set("lsblk/nvme0n1p3.PKNAME", "nvme0n1");
		const r = m.run(["status"]);
		expect(r.stdout).toContain("the way back until");
		expect(NEW_SERIAL).toBeTruthy();
		expect(OLD_SERIAL).toBeTruthy();
	});
});

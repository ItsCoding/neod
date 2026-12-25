import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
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

describe("run.sh starts the VM with an NVMe disk, without the main disk, with its own UEFI variables (preboot M1, T2)", () => {
	// A fake qemu-system-x86_64 on PATH prints one argument per line into a file: the tests read the exact arguments run.sh builds.
	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "neo-qemu-args-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(join(qc, "disks"), { recursive: true });
		mkdirSync(join(qc, "run"), { recursive: true });
		mkdirSync(bin);
		writeFileSync(join(qc, "OVMF_VARS.template.fd"), "template");
		for (const f of ["nuc.qcow2", "nvme.qcow2"])
			writeFileSync(join(qc, "disks", f), "x");
		const argsFile = join(dir, "args.txt");
		writeFileSync(
			join(bin, "qemu-system-x86_64"),
			`#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
		);
		chmodSync(join(bin, "qemu-system-x86_64"), 0o755);
		const run = (...args: string[]) => {
			const r = spawnSync(TEST_BASH, [join(QEMU, "run.sh"), ...args], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					NEO_QEMU_CACHE: qc,
					NEO_QEMU_SHARE: join(dir, "share"),
				},
			});
			let qemuArgs: string[] = [];
			try {
				qemuArgs = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
			} catch {}
			return {
				status: r.status,
				out: `${r.stdout}${r.stderr}`,
				args: qemuArgs,
			};
		};
		return { qc, run };
	}

	test("--nvme FILE adds exactly the NVMe drive and device, and the SATA disk stays", () => {
		const { qc, run } = setup();
		const r = run(
			"start",
			"t1",
			"--sata",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--nvme",
			`${qc}/disks/nvme.qcow2`,
		);
		expect(r.status).toBe(0);
		expect(r.args).toContain(
			`if=none,id=n0,file=${qc}/disks/nvme.qcow2,format=qcow2,discard=unmap,detect-zeroes=unmap`,
		);
		expect(r.args).toContain("nvme,drive=n0,serial=NEOMOVE000002,bootindex=2");
		expect(r.args.some((a) => a.startsWith("if=none,id=d0,"))).toBe(true);
		expect(r.args.some((a) => a.includes("serial=NEOSSD000001"))).toBe(true);
	});

	test("an NVMe file outside the cache is refused and qemu never starts", () => {
		const { qc, run } = setup();
		const r = run(
			"start",
			"t2",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--nvme",
			"/tmp/x.qcow2",
		);
		expect(r.status).not.toBe(0);
		expect(r.out).toContain("the nvme disk must be under");
		expect(r.args).toEqual([]);
	});

	test("--no-main starts without any SATA or main drive and boots from the NVMe disk", () => {
		const { qc, run } = setup();
		const r = run(
			"start",
			"t3",
			"--no-main",
			"--nvme",
			`${qc}/disks/nvme.qcow2`,
		);
		expect(r.status).toBe(0);
		expect(r.args.some((a) => a.includes("id=d0"))).toBe(false);
		expect(r.args.some((a) => a.includes("drive=d0"))).toBe(false);
		expect(r.args.some((a) => a.includes("NEOSSD000001"))).toBe(false);
		expect(r.args.some((a) => a.includes("id=n0"))).toBe(true);
	});

	test("--no-main without --nvme, or together with --disk, is refused", () => {
		const { qc, run } = setup();
		expect(run("start", "t4", "--no-main").status).not.toBe(0);
		const both = run(
			"start",
			"t5",
			"--no-main",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--nvme",
			`${qc}/disks/nvme.qcow2`,
		);
		expect(both.status).not.toBe(0);
		expect(both.args).toEqual([]);
	});

	test("--vars FILE is the UEFI variable store, made from the template when new, and must be under the cache", () => {
		const { qc, run } = setup();
		const r = run(
			"start",
			"t6",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--vars",
			`${qc}/run/reset-vars.fd`,
		);
		expect(r.status).toBe(0);
		expect(r.args).toContain(
			`if=pflash,format=raw,unit=1,file=${qc}/run/reset-vars.fd`,
		);
		expect(readFileSync(`${qc}/run/reset-vars.fd`, "utf8")).toBe("template");
		const bad = run(
			"start",
			"t7",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--vars",
			"/tmp/vars.fd",
		);
		expect(bad.status).not.toBe(0);
		expect(bad.out).toContain("the vars file must be under");
	});

	test("--fwd adds one forward to the guest's own address, repeatable", () => {
		const { qc, run } = setup();
		const r = run(
			"start",
			"t9",
			"--disk",
			`${qc}/disks/nuc.qcow2`,
			"--fwd",
			"2224:2222",
			"--fwd",
			"9443:443",
		);
		expect(r.status).toBe(0);
		const nd = r.args.find((a) => a.startsWith("user,id=n0,")) ?? "";
		expect(nd).toContain(",hostfwd=tcp:127.0.0.1:2224-10.0.2.15:2222");
		expect(nd).toContain(",hostfwd=tcp:127.0.0.1:9443-10.0.2.15:443");
		expect(nd).toContain("hostfwd=tcp:127.0.0.1:2222-:22");
	});

	test("--fwd takes two port numbers only, and --nvme/--vars refuse a .. path out of the cache", () => {
		const { qc, run } = setup();
		const disk = ["--disk", `${qc}/disks/nuc.qcow2`];
		const inject = run(
			"start",
			"f1",
			...disk,
			"--fwd",
			"1:2,hostfwd=tcp::3-:4",
		);
		expect(inject.status).not.toBe(0);
		expect(inject.out).toContain("--fwd needs HOSTPORT:GUESTPORT");
		expect(inject.args).toEqual([]);
		expect(run("start", "f2", ...disk, "--fwd", "2224").status).not.toBe(0);
		const nvme = run("start", "f3", ...disk, "--nvme", `${qc}/../x.qcow2`);
		expect(nvme.status).not.toBe(0);
		expect(nvme.out).toContain("must not contain ..");
		const vars = run("start", "f4", ...disk, "--vars", `${qc}/run/../../v.fd`);
		expect(vars.status).not.toBe(0);
		expect(vars.out).toContain("must not contain ..");
		expect(vars.args).toEqual([]);
	});

	test("without --vars the per-VM store is used as before", () => {
		const { qc, run } = setup();
		const r = run("start", "t8", "--disk", `${qc}/disks/nuc.qcow2`);
		expect(r.status).toBe(0);
		expect(r.args).toContain(
			`if=pflash,format=raw,unit=1,file=${qc}/run/t8/vars.fd`,
		);
	});
});

describe("disks.sh fresh nvme makes a sparse NVMe disk and save/load/drop carry it (preboot M1, T2)", () => {
	test("fresh nvme creates nvme.qcow2 of NEO_QEMU_NVME_GIB (default 240)", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-qemu-disks-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(join(qc, "disks"), { recursive: true });
		mkdirSync(join(qc, "run"), { recursive: true });
		mkdirSync(bin);
		const log = join(dir, "img.txt");
		writeFileSync(
			join(bin, "qemu-img"),
			`#!/bin/bash\nprintf '%s\\n' "$*" >> "${log}"\ntouch "\${@: -2:1}"\n`,
		);
		chmodSync(join(bin, "qemu-img"), 0o755);
		const run = (gib?: string) =>
			spawnSync(TEST_BASH, [join(QEMU, "disks.sh"), "fresh", "nvme"], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					NEO_QEMU_CACHE: qc,
					...(gib ? { NEO_QEMU_NVME_GIB: gib } : {}),
				},
			});
		expect(run().status).toBe(0);
		expect(run("512").status).toBe(0);
		const lines = readFileSync(log, "utf8").trim().split("\n");
		expect(lines[0]).toBe(`create -q -f qcow2 ${qc}/disks/nvme.qcow2 240G`);
		expect(lines[1]).toBe(`create -q -f qcow2 ${qc}/disks/nvme.qcow2 512G`);
	});

	// Runs the real script on small throw-away qcow2 files in a temp folder: no VM is started, status finds no run folder (= stopped).
	test("save, load and drop act on the same files fresh creates (nuc, nas, usb, nvme)", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-qemu-ckpt-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const disks = join(qc, "disks");
		mkdirSync(disks, { recursive: true });
		mkdirSync(join(qc, "run"), { recursive: true });
		const names = ["nuc", "nas", "usb", "nvme"];
		const make = (name: string, mib: number) => {
			const f = join(disks, `${name}.qcow2`);
			rmSync(f, { force: true });
			const r = spawnSync("qemu-img", [
				"create",
				"-q",
				"-f",
				"qcow2",
				f,
				`${mib}M`,
			]);
			// a CI box without qemu-img: the scripts only copy, so distinct bytes do the same job
			if (r.status !== 0) writeFileSync(f, `disk ${name} ${mib}`);
		};
		const bytes = (file: string) => readFileSync(join(disks, file));
		const run = (...args: string[]) =>
			spawnSync(TEST_BASH, [join(QEMU, "disks.sh"), ...args], {
				encoding: "utf8",
				env: { ...process.env, NEO_QEMU_CACHE: qc },
			});
		names.forEach((n, i) => {
			make(n, i + 1);
		});
		const before = Object.fromEntries(
			names.map((n) => [n, bytes(`${n}.qcow2`)]),
		);

		const save = run("save", "t1");
		expect(save.status, save.stderr).toBe(0);
		for (const n of names) {
			expect(bytes(`t1-${n}.qcow2`).equals(before[n] as Buffer)).toBe(true);
		}
		// the main disk is carried under the name fresh gives it, never under "neo-host"
		expect(() => bytes("t1-neo-host.qcow2")).toThrow();

		// the machines moved on: every current disk differs from the checkpoint
		names.forEach((n, i) => {
			make(n, i + 11);
		});
		for (const n of names) {
			expect(bytes(`${n}.qcow2`).equals(before[n] as Buffer)).toBe(false);
		}

		const load = run("load", "t1");
		expect(load.status, load.stderr).toBe(0);
		for (const n of names) {
			expect(bytes(`${n}.qcow2`).equals(before[n] as Buffer)).toBe(true);
			expect(bytes(`t1-${n}.qcow2`).equals(before[n] as Buffer)).toBe(true);
		}

		// a second checkpoint stays when the first is dropped
		expect(run("save", "t2").status).toBe(0);
		const drop = run("drop", "t1");
		expect(drop.status, drop.stderr).toBe(0);
		for (const n of names) {
			expect(() => bytes(`t1-${n}.qcow2`)).toThrow();
			expect(bytes(`t2-${n}.qcow2`).equals(before[n] as Buffer)).toBe(true);
			expect(bytes(`${n}.qcow2`).equals(before[n] as Buffer)).toBe(true);
		}
	});
});

describe("headscale.sh runs the control server and a test client from pinned images (preboot M1, T2)", () => {
	// A fake docker on PATH records every call and answers like the few commands the script reads.
	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "neo-hs-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(qc, { recursive: true });
		mkdirSync(bin);
		const calls = join(dir, "calls.txt");
		writeFileSync(
			join(bin, "docker"),
			[
				"#!/bin/bash",
				`printf '%s\\n' "$*" >> "${calls}"`,
				'case "$*" in',
				'  "inspect -f"*) echo "${FAKE_RUNNING:-false}" ;;',
				'  "network inspect"*) exit 1 ;;',
				'  *"users list -o json"*) echo \'[{"id": 7, "name": "neo"}]\' ;;',
				'  *"preauthkeys create"*) echo "key created"; echo "hskey-auth-0123456789abcdefABCDEF_xyz" ;;',
				'  *"tailscale ip -4"*) echo 100.64.0.2 ;;',
				"esac",
				"exit 0",
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "docker"), 0o755);
		const run = (...args: string[]) => runWith({}, ...args);
		const runWith = (extra: Record<string, string>, ...args: string[]) => {
			const r = spawnSync(TEST_BASH, [join(QEMU, "headscale.sh"), ...args], {
				encoding: "utf8",
				env: {
					...process.env,
					...extra,
					PATH: `${bin}:${process.env.PATH}`,
					NEO_QEMU_CACHE: qc,
				},
			});
			let log: string[] = [];
			try {
				log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
			} catch {}
			return { status: r.status, stdout: r.stdout, err: r.stderr, calls: log };
		};
		return { qc, run, runWith };
	}

	test("up starts headscale and uses only image@sha256: references, loopback publishing and no outside DERP map", () => {
		const { qc, run } = setup();
		const r = run("up");
		expect(r.status).toBe(0);
		const runs = r.calls.filter((c) => c.startsWith("run "));
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatch(/headscale\/headscale@sha256:[0-9a-f]{64} serve$/);
		expect(runs[0]).toContain("-p 127.0.0.1:18080:18080");
		for (const c of r.calls) {
			for (const m of c.matchAll(/ ((?:headscale|tailscale)\/[a-z]+)(\S*)/g))
				expect(m[2]).toMatch(/^@sha256:[0-9a-f]{64}/);
		}
		const cfg = readFileSync(join(qc, "headscale", "config.yaml"), "utf8");
		// https: the embedded DERP relay does not work over plain http (measured), so the control server has a private CA
		expect(cfg).toContain("server_url: https://neo-headscale:18080");
		expect(cfg).toContain("tls_cert_path:");
		expect(cfg).toContain("urls: []");
		expect(cfg).toContain("disable_check_updates: true");
		expect(cfg).not.toContain("controlplane.tailscale.com");
		const policy = JSON.parse(
			readFileSync(join(qc, "headscale", "policy.json"), "utf8"),
		);
		expect(policy.acls[0].dst).toEqual(["tag:neod-unlock:443,2222"]);
	});

	test("authkey prints only the key", () => {
		const { runWith } = setup();
		const r = runWith(
			{ FAKE_RUNNING: "true" },
			"authkey",
			"--tag",
			"tag:neod-unlock",
		);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("hskey-auth-0123456789abcdefABCDEF_xyz\n");
		const create = r.calls.find((c) => c.includes("preauthkeys create"));
		expect(create).toContain("--user 7");
		expect(create).toContain("--tags tag:neod-unlock");
	});

	test("authkey refuses a tag outside the two the policy knows", () => {
		const { runWith } = setup();
		const r = runWith(
			{ FAKE_RUNNING: "true" },
			"authkey",
			"--tag",
			"tag:other",
		);
		expect(r.status).not.toBe(0);
		expect(r.stdout).toBe("");
	});

	test("client-up joins a pinned tailscale container with a key tagged tag:neod-test", () => {
		const { runWith } = setup();
		const r = runWith({ FAKE_RUNNING: "true" }, "client-up");
		expect(r.status).toBe(0);
		const runs = r.calls.filter((c) => c.startsWith("run "));
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatch(/tailscale\/tailscale@sha256:[0-9a-f]{64}$/);
		// a test node never uploads logs to Tailscale's log service
		expect(runs[0]).toContain("-e TS_NO_LOGS_NO_SUPPORT=true");
		expect(r.calls.some((c) => c.includes("--tags tag:neod-test"))).toBe(true);
	});

	test("without a running headscale, authkey and client-up refuse", () => {
		const { run } = setup();
		expect(run("authkey").status).not.toBe(0);
		expect(run("client-up").status).not.toBe(0);
	});
});

// The two-disk scenarios of the system move (plan M5, T25): install/tools/system-move/qemu. They run in QEMU guests; here only what they build and how they
// treat a secret.
const MOVEQ = join(
	import.meta.dirname,
	"..",
	"..",
	"install",
	"tools",
	"system-move",
	"qemu",
);
const readMove = (rel: string) => readFileSync(join(MOVEQ, rel), "utf8");
const codeOf = (text: string) =>
	text
		.split("\n")
		.filter((l) => !l.trim().startsWith("#"))
		.join("\n");

describe("the two-disk scenario library builds the two machines of a move (plan M5, T25)", () => {
	function setup() {
		const dir = mkdtempSync(join(tmpdir(), "neo-move-qemu-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(join(qc, "disks"), { recursive: true });
		mkdirSync(join(qc, "run"), { recursive: true });
		mkdirSync(bin);
		writeFileSync(join(qc, "OVMF_VARS.template.fd"), "template");
		for (const f of ["nuc.qcow2", "nvme.qcow2"])
			writeFileSync(join(qc, "disks", f), "x");
		const argsFile = join(dir, "args.txt");
		writeFileSync(
			join(bin, "qemu-system-x86_64"),
			`#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
		);
		chmodSync(join(bin, "qemu-system-x86_64"), 0o755);
		const run = (fn: string) => {
			const r = spawnSync(
				TEST_BASH,
				["-c", `. "${join(MOVEQ, "lib.sh")}"; ${fn}`],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH}`,
						NEO_QEMU_CACHE: qc,
						NEO_QEMU_SHARE: join(dir, "share"),
						NEO_M5_RESULTS: join(dir, "results"),
					},
				},
			);
			let args: string[] = [];
			try {
				args = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
			} catch {}
			return { status: r.status, out: `${r.stdout}${r.stderr}`, args };
		};
		return { qc, run };
	}

	test("boot_old attaches the SATA old disk, the NVMe disk and the unlock ssh forward", () => {
		const { qc, run } = setup();
		const r = run("boot_old");
		expect(r.status).toBe(0);
		expect(r.args.some((a) => a.includes(`file=${qc}/disks/nuc.qcow2`))).toBe(
			true,
		);
		expect(r.args).toContain("nvme,drive=n0,serial=NEOMOVE000002");
		// no bootindex: the firmware's own entries decide every cold start (found by the proof: OVMF re-sorts BootOrder by bootindex at every start)
		expect(r.args.some((a) => a.includes("bootindex"))).toBe(false);
		expect(r.args.some((a) => a.includes("ide-hd,drive=d0"))).toBe(true);
		expect(r.args.join(" ")).toContain(
			"hostfwd=tcp:127.0.0.1:2224-10.0.2.15:2222",
		);
	});

	test("boot_new starts without the old disk: only the NVMe disk is attached", () => {
		const { run } = setup();
		const r = run("boot_new");
		expect(r.status).toBe(0);
		expect(r.args.some((a) => a.startsWith("if=none,id=d0,"))).toBe(false);
		expect(r.args).toContain("nvme,drive=n0,serial=NEOMOVE000002");
	});
});

describe("a password of the scenarios never reaches an argument list (plan M5: only files, answer files and the serial console)", () => {
	test("the test password is written only by the secrets command, with shell builtins", () => {
		for (const f of ["scenarios.sh", "provision.sh"]) {
			const lines = codeOf(readMove(f))
				.split("\n")
				.filter((l) => /\$M5_PW\b|\$\{M5_PW\}|\$M5_WRONG\b/.test(l));
			// the four printf builtin lines of cmd_secrets, and nothing else
			for (const l of lines) expect(l).toMatch(/^\s*printf /);
		}
		const guest = ["unlock-page.sh", "unlock-ssh.sh"].map((f) =>
			codeOf(readMove(`guest/${f}`)),
		);
		for (const code of guest)
			expect(code).not.toMatch(/\$M5_PW\b|\$M5_WRONG\b/);
	});

	test("the page unlock hands the body to curl as a file, never as an argument", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-unlock-page-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(join(qc, "ssh"), { recursive: true });
		mkdirSync(bin);
		writeFileSync(
			join(qc, "ssh", "m5-unlock-body.json"),
			'{"password":"pw-from-a-file-0123"}',
		);
		const argsFile = join(dir, "curl-args.txt");
		writeFileSync(
			join(bin, "curl"),
			`#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
		);
		chmodSync(join(bin, "curl"), 0o755);
		const r = spawnSync(
			TEST_BASH,
			[join(MOVEQ, "guest", "unlock-page.sh"), "unlock"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					NEO_QEMU_CACHE: qc,
					NEO_M5_RESULTS: join(dir, "results"),
				},
			},
		);
		expect(r.status).toBe(0);
		const argv = readFileSync(argsFile, "utf8");
		expect(argv).not.toContain("pw-from-a-file-0123");
		expect(argv).toContain(`@${qc}/ssh/m5-unlock-body.json`);
		expect(argv).toContain("https://127.0.0.1:8443/unlock");
	});

	test("the expect helpers read the password from a file", () => {
		expect(readMove("guest/unlock-ssh.exp")).toContain("open $pwfile r");
		expect(readMove("guest/unlock-console.exp")).toContain("open $pwfile r");
		for (const f of ["guest/unlock-ssh.exp", "guest/unlock-console.exp"])
			expect(readMove(f)).not.toMatch(/env\(.*PASS/i);
	});
});

describe("the raw scan of the new disk counts a failed scan as a failure and has a positive control (plan M5, E7)", () => {
	const scan = codeOf(readMove("guest/name-scan.sh"));
	test("it reads with grep -z (a disk of zeros is one endless line otherwise) and fixed strings", () => {
		expect(scan).toContain("grep -a -z -c -F");
		expect(scan).not.toMatch(/grep -a -c/);
	});
	test("a grep exit of 2 or more is a FAIL, never a pass", () => {
		expect(scan).toMatch(/\[ "\$rc" -ge 2 \]/);
		expect(scan).toContain("the scan proves nothing");
	});
	test("a token planted in zeros must be found by both pipelines (control)", () => {
		expect(scan).toContain("control:");
		expect(scan).toContain('[ "$c1" = 1 ] && [ "$c2" = 1 ]');
	});
	test("it scans the ESP, /boot, the reserve, the ciphertext and every unpacked initramfs image", () => {
		for (const part of ["p1", "p2", "p3", "reserve", "unmkinitramfs"])
			expect(scan).toContain(part);
	});
});

describe("scenarios.sh names its commands and refuses anything else (plan M5)", () => {
	test("an unknown command prints the usage and exits 2", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-scenarios-"));
		dirs.push(dir);
		const r = spawnSync(TEST_BASH, [join(MOVEQ, "scenarios.sh"), "nothing"], {
			encoding: "utf8",
			env: {
				...process.env,
				NEO_QEMU_CACHE: join(dir, "qc"),
				NEO_M5_RESULTS: join(dir, "results"),
			},
		});
		expect(r.status).toBe(2);
		expect(r.stdout + r.stderr).toContain("scenarios.sh p1");
	});
});

describe("the accelerator of the guests: KVM where /dev/kvm is usable, else emulation, and the run says which (CI proof)", () => {
	function start(accel: string | undefined) {
		const dir = mkdtempSync(join(tmpdir(), "neo-qemu-accel-"));
		dirs.push(dir);
		const qc = join(dir, "qc");
		const bin = join(dir, "bin");
		mkdirSync(join(qc, "disks"), { recursive: true });
		mkdirSync(join(qc, "run"), { recursive: true });
		mkdirSync(bin);
		writeFileSync(join(qc, "OVMF_VARS.template.fd"), "template");
		writeFileSync(join(qc, "disks", "nuc.qcow2"), "x");
		const argsFile = join(dir, "args.txt");
		writeFileSync(
			join(bin, "qemu-system-x86_64"),
			`#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
		);
		chmodSync(join(bin, "qemu-system-x86_64"), 0o755);
		const env: Record<string, string | undefined> = {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			NEO_QEMU_CACHE: qc,
			NEO_QEMU_SHARE: join(dir, "share"),
			NEO_QEMU_ACCEL: accel,
		};
		const r = spawnSync(
			TEST_BASH,
			[
				join(QEMU, "run.sh"),
				"start",
				"t1",
				"--disk",
				join(qc, "disks", "nuc.qcow2"),
			],
			{ encoding: "utf8", env },
		);
		const args = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
		return { out: r.stdout + r.stderr, args };
	}

	test("NEO_QEMU_ACCEL=kvm starts qemu with -accel kvm and says KVM", () => {
		const r = start("kvm");
		expect(r.args[r.args.indexOf("-accel") + 1]).toBe("kvm");
		expect(r.out).toContain("(KVM,");
	});

	test("NEO_QEMU_ACCEL=tcg starts qemu with the multi-threaded emulation and says TCG", () => {
		const r = start("tcg");
		expect(r.args[r.args.indexOf("-accel") + 1]).toBe("tcg,thread=multi");
		expect(r.out).toContain("(TCG,");
	});
});

describe("the CI driver of the proof (workflow preboot-proof.yml)", () => {
	const CI = join(MOVEQ, "ci");

	test("plan.sh lists every group, picks the named ones, and runs any other word as an ad-hoc scenario", () => {
		const all = JSON.parse(
			spawnSync(TEST_BASH, [join(CI, "plan.sh")], { encoding: "utf8" }).stdout,
		);
		expect(all.include.map((i: { group: string }) => i.group)).toEqual(
			expect.arrayContaining(["plain-happy", "enc-happy"]),
		);
		const some = JSON.parse(
			spawnSync(TEST_BASH, [join(CI, "plan.sh"), "gates-g6", "p1"], {
				encoding: "utf8",
			}).stdout,
		);
		expect(some.include).toEqual([
			{ group: "gates-g6", scenarios: expect.stringContaining("g9") },
			{ group: "adhoc", scenarios: "p1" },
		]);
	});

	test("every scenario of groups.txt is a command of scenarios.sh", () => {
		const groups = readFileSync(join(CI, "groups.txt"), "utf8")
			.split("\n")
			.filter((l) => l && !l.startsWith("#"))
			.flatMap((l) => l.split(": ")[1].split(" "));
		const sources = [
			"scenarios.sh",
			"plain.sh",
			"encrypted.sh",
			"gates.sh",
			"ts.sh",
			"doubts.sh",
		]
			.map((f) => readFileSync(join(MOVEQ, f), "utf8"))
			.join("\n");
		for (const s of groups) expect(sources).toContain(`cmd_${s}()`);
	});

	test("gcheck passes the item as the FIRST argument: a guest script that reads $1 reads the item, its own arguments start at $2", () => {
		const callers = [
			"scenarios.sh",
			"plain.sh",
			"encrypted.sh",
			"gates.sh",
			"ts.sh",
			"doubts.sh",
		]
			.map((f) => readFileSync(join(MOVEQ, f), "utf8"))
			.join("\n");
		const scripts = [
			...callers.matchAll(/gcheck "\$GUEST\/([a-z0-9-]+\.sh)"/g),
		].map((m) => m[1]);
		expect(scripts.length).toBeGreaterThan(15);
		for (const s of new Set(scripts)) {
			const body = readFileSync(join(MOVEQ, "guest", s), "utf8");
			const first = body.match(/^(\w+)="\$\{1[:?-]/m);
			if (first) expect(first[1], `${s} reads $1 as ${first[1]}`).toBe("item");
		}
	});

	test("run.sh stop does not hang on a guest that ignores the power-down request: the QMP call has a bound and the request is repeated", () => {
		const run = read("run.sh");
		expect(run).toContain('nc -w 20 -U "$D/qmp.sock"');
		expect(run).toContain("ask again every half minute");
	});

	test("the workflow runs at most two jobs at a time, a push runs nothing without [proof], and no scenario is in two groups", () => {
		const wf = readFileSync(
			join(MOVEQ, "../../../../.github/workflows/preboot-proof.yml"),
			"utf8",
		);
		expect(wf).toContain("max-parallel: 2\n");
		expect(wf).toContain(
			"contains(github.event.head_commit.message, '[proof]')",
		);
		const all = readFileSync(join(CI, "groups.txt"), "utf8")
			.split("\n")
			.filter((l) => l && !l.startsWith("#"))
			.flatMap((l) => l.split(": ")[1].split(" "));
		expect(new Set(all).size).toBe(all.length);
	});

	test("scan-results.sh fails on a recovery key, the test password or a private key, and names the file but not the text", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-scan-"));
		dirs.push(dir);
		const scan = () =>
			spawnSync(TEST_BASH, [join(CI, "scan-results.sh")], {
				encoding: "utf8",
				env: { ...process.env, NEO_M5_RESULTS: dir },
			});
		writeFileSync(join(dir, "ok.log"), "all fine\n");
		expect(scan().status).toBe(0);
		const key =
			"AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH";
		writeFileSync(join(dir, "bad.log"), `the key ${key}\n`);
		const r = scan();
		expect(r.status).toBe(1);
		expect(r.stdout + r.stderr).toContain("bad.log");
		expect(r.stdout + r.stderr).not.toContain(key);
		writeFileSync(
			join(dir, "bad.log"),
			"a disk password for the qemu proofs\n",
		);
		expect(scan().status).toBe(1);
	});
});

describe("base-key.sh keys the cached base by what it is built from, not by the scenarios or the move tool (CI proof)", () => {
	const REPO = join(import.meta.dirname, "..", "..");
	const key = () =>
		spawnSync(TEST_BASH, [join(MOVEQ, "ci", "base-key.sh")], {
			encoding: "utf8",
			cwd: REPO,
		}).stdout.trim();

	test("sixteen hex digits, the same twice", () => {
		expect(key()).toMatch(/^[0-9a-f]{16}$/);
		expect(key()).toBe(key());
	});

	// review m8: stage 80 installs a file of the tools folder, which sync-tool does not replace where it is installed
	test("every file of the tools folder that a stage installs is part of the key", () => {
		const text = readFileSync(join(MOVEQ, "ci", "base-key.sh"), "utf8");
		const stages = join(REPO, "install/stages");
		const used = readdirSync(stages).flatMap((f) =>
			[
				...readFileSync(join(stages, f), "utf8").matchAll(
					/"\$HERE\/(tools\/[\w./-]+)"/g,
				),
			].map((hit) => `install/${hit[1]}`),
		);
		expect(used).toContain("install/tools/state-lock/common.sh");
		for (const f of [
			...used,
			"install/tools/system-move/root.list",
			"install/tools/home-folders.sh",
			"install/tools/home-tidy.sh",
		])
			expect(text).toContain(f);
	});

	test("the files that sync-tool and the scenarios replace are not part of the key", () => {
		const text = readFileSync(join(MOVEQ, "ci", "base-key.sh"), "utf8");
		expect(text).toContain("':(exclude)install/tools'");
		for (const f of [
			"scenarios.sh",
			"plain.sh",
			"encrypted.sh",
			"gates.sh",
			"ts.sh",
			"doubts.sh",
		])
			expect(text).not.toContain(`$Q/${f}`);
		// the provisioning files are
		for (const f of [
			"provision.sh",
			"ci/build-base.sh",
			"guest/install-neo.sh",
		])
			expect(text).toContain(`$Q/${f}`);
	});
});

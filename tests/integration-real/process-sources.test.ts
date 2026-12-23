import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseStat } from "../../apps/server/src/helper/proc.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import { type Program, startProgram } from "../support/process-programs.js";
import {
	type MountstatsEntry,
	opBytesDelta,
	opCounts,
	opsRaised,
	parseFdinfo,
	parseMountinfo,
	parseMountstats,
	parseProcIo,
	parseSs,
	type SsSocket,
	sandboxUnit,
} from "../support/process-sources.js";
import { cleanupInnerDocker, ensureDockerHost } from "./docker-host.js";
import {
	container,
	copyDirInto,
	install,
	ok,
	releaseTarball,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import {
	freezeNfsServer,
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";

// The data sources of the process overview, proven before anything is built on them
// (docs: the design "Activity: processes with disk, network and NAS use", section 3). Each case states the sentence of the
// design it proves; a failure names that sentence and prints the raw kernel values before and after. Every measured number is
// logged in a line that starts with `P1 ` (grep the shard log for it).
//
// The kernel under test is the one of the Docker host (the CI runner's), not Debian 13's: the dev target is a container.
//
// The cases that expect something the design did NOT say (the parent of a reaped child, the root of an NFS bind mount, the
// name of a deleted file on NFS, today's holder scan and bind mounts) are findings: they pin what the kernel does.

const remote = `/var/tmp/neo-p1-rel-${process.pid}`;
/** Not under /tmp or /var/tmp: the helper's sandbox hides those (PrivateTmp). Mirrors the folders of the repository. */
const DIR = "/opt/neo-p1-test";
const FIXTURES = `${DIR}/tests/integration-real/fixtures/process-sources`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const UNITS = "/etc/systemd/system";
const POINT = "/mnt/neo/nas";
const BOX = "neo-t-p1-hold";
const SLEEPERS = "neo-p1-sleepers";
const MIB = 1024 * 1024;
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
/** The operations a NAS answers from memory: METADATA_OPS of apps/server/src/storage/nfs-activity.ts. */
const CHECK_OPS = new Set([
	"NULL",
	"GETATTR",
	"ACCESS",
	"LOOKUP",
	"LOOKUP_ROOT",
	"FSSTAT",
	"FSINFO",
	"PATHCONF",
	"STATFS",
	"SERVER_CAPS",
]);

const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};
const neo: HelperClient = createRealHelper({
	connect: relayAs("neo"),
	timeoutMs: 120_000,
});

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`process-sources: all cases skipped: ${skipNfs}`);

// ---- reading the kernel's records in the target ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (name: string, data: unknown) =>
	console.log(`P1 ${name} ${JSON.stringify(data)}`);
/** The message of an assertion: which sentence of the design a failure contradicts, and the numbers. */
const claim = (where: string, says: string, raw: unknown) =>
	`design ${where} says "${says}". If this fails, that statement is WRONG. Measured: ${JSON.stringify(raw)}`;
const cat = (path: string) => ok(["cat", path]);
const linkOf = (path: string) => run(["readlink", path]).out.trim();

function io(pid: number) {
	const raw = cat(`/proc/${pid}/io`);
	const parsed = parseProcIo(raw);
	if (!parsed)
		throw new Error(
			`design 3.1: /proc/<pid>/io does not have the seven counters the parser expects:\n${raw}`,
		);
	return { ...parsed, raw };
}

interface Nfs {
	entry: MountstatsEntry;
	/** What a log line keeps of the kernel's text. */
	raw: { bytes: string; lines: string[] };
	serverRead: number;
	serverWrite: number;
}

/** The share's block of /proc/self/mountstats. */
function nfs(): Nfs {
	const text = cat("/proc/self/mountstats");
	const block =
		text
			.split(/^(?=device )/m)
			.find((b) => b.includes(` mounted on ${POINT} with fstype nfs`)) ?? "";
	const entry = parseMountstats(block)[0];
	if (!entry?.bytes)
		throw new Error(
			`design 3.2: no NFS statistics for ${POINT} in /proc/self/mountstats:\n${block || text}`,
		);
	const lines = block.split("\n").map((l) => l.trim());
	return {
		entry,
		raw: {
			bytes: lines.find((l) => l.startsWith("bytes:")) ?? "",
			lines: lines.filter((l) => /^(READ|WRITE|COMMIT):/.test(l)),
		},
		serverRead: entry.bytes.serverRead,
		serverWrite: entry.bytes.serverWrite,
	};
}

const raised = (a: Nfs, b: Nfs) => opsRaised(a.entry, b.entry);
const sumOf = (ops: Record<string, number>, names: string[]) =>
	names.reduce((n, op) => n + (ops[op] ?? 0), 0);

/** Waits until the share's request counters stand still for 5 s, so that what follows is measured on an idle share. */
async function quiet(): Promise<void> {
	let before = nfs();
	for (let i = 0; i < 24; i++) {
		await sleep(5000);
		const after = nfs();
		if (Object.keys(raised(before, after)).length === 0) return;
		log("not-quiet-yet", raised(before, after));
		before = after;
	}
	throw new Error(
		"the share never became idle: something in the dev target keeps using it, the measurement would be void",
	);
}

const dropCaches = () => sh("sync && echo 3 > /proc/sys/vm/drop_caches");

/** Runs a shell snippet in the NFS server container, where `$E` is the exported folder. */
function seed(script: string): void {
	const r = onServer(["bash", "-c", `set -e; E=${NFS_EXPORT}; ${script}`]);
	if (r.status !== 0) throw new Error(`seeding failed: ${r.stderr}`);
}

interface Holder {
	pid: number;
	comm: string;
	kind: "fd" | "cwd";
	link: string;
	share: string;
	sharePath: string;
	deleted: boolean;
	mountPoint: string;
	mountRoot: string;
	mntId: number;
	fd?: number;
	pos?: number;
	flags?: number;
	fdinfo?: string;
}
interface ReadAll {
	pid: number;
	oDirectory: number;
	self: { capBnd: string; seccomp: string; noNewPrivs: string };
	shares: {
		name: string;
		mounted: boolean;
		dev: string | null;
		root: string | null;
	}[];
	rounds: {
		ms: number;
		cpuMs: number;
		pids: number;
		holders: number;
		[key: string]: unknown;
	}[];
	holders: Holder[];
	ioReadable: number[];
	ioDenied: { pid: number; code: string; comm: string }[];
}

const readAllArgs = (mode: string, rounds: number, shares = "nas") => [
	`${FIXTURES}/read-all.mjs`,
	"--mode",
	mode,
	"--rounds",
	String(rounds),
	"--shares",
	shares,
];
const readAll = (mode: string, rounds: number, shares = "nas"): ReadAll =>
	JSON.parse(ok([NODE, ...readAllArgs(mode, rounds, shares)]));

// ---- programs that stay alive across cases ----

const programs = new Set<Program>();
async function start(script: string, ...args: string[]): Promise<Program> {
	const program = await startProgram("docker", [
		"exec",
		"-i",
		container,
		NODE,
		`${FIXTURES}/${script}`,
		...args,
	]);
	programs.add(program);
	return program;
}
async function stop(program: Program): Promise<void> {
	programs.delete(program);
	await program.stop();
}

let writer: Program | undefined;
/** The writer of case 1: a process of the host with a file of the share open for writing. */
const ensureWriter = async () => {
	writer ??= await start("writer.mjs", `${POINT}/p1-write`, "32");
	return writer;
};

let hostHolder: Program | undefined;
const ensureHostHolder = async () => {
	if (!hostHolder) {
		seed("echo held > $E/p1-hold");
		hostHolder = await start("hold.mjs", `${POINT}/p1-hold`);
	}
	return hostHolder;
};

let boxPid = 0;
/** A container with a sub folder of the share bound at /data: reads /data/big once, then holds /data/f open. */
async function ensureBox(): Promise<number> {
	if (boxPid > 0) return boxPid;
	seed(
		"mkdir -p $E/p1-sub; dd if=/dev/urandom of=$E/p1-sub/big bs=1M count=8 status=none; echo held > $E/p1-sub/f",
	);
	dropCaches();
	run(["docker", "rm", "-f", BOX]);
	ok([
		"docker",
		"run",
		"-d",
		"--name",
		BOX,
		"--label",
		"neo.test=1",
		"-v",
		`${POINT}/p1-sub:/data`,
		"busybox:1.37",
		"sh",
		"-c",
		"dd if=/data/big of=/dev/null bs=1M; exec 3< /data/f; sleep 3600; :",
	]);
	const pid = Number(
		ok(["docker", "inspect", "--format", "{{.State.Pid}}", BOX]).trim(),
	);
	for (let i = 0; i < 60; i++) {
		if (linkOf(`/proc/${pid}/fd/3`) === "/data/f") {
			boxPid = pid;
			return pid;
		}
		await sleep(1000);
	}
	throw new Error(
		`design 3.3: the fd link of a container's bind mount is not /data/f but "${linkOf(`/proc/${pid}/fd/3`)}"; container log: ${run(["docker", "logs", BOX]).err}`,
	);
}
const boxCgroup = (pid: number) =>
	`/sys/fs/cgroup${cat(`/proc/${pid}/cgroup`).trim().split("::")[1]}`;
/** Every process of the container. */
const boxPids = (pid: number) =>
	cat(`${boxCgroup(pid)}/cgroup.procs`)
		.trim()
		.split("\n")
		.map(Number);

// ---- one-shot units with the sandbox of an installed unit ----

function runSandboxed(
	name: string,
	from: string,
	execStart: string,
	change: (unit: string) => string = (unit) => unit,
): string {
	const out = `/var/log/${name}.out`;
	const err = `/var/log/${name}.err`;
	const unit = change(
		sandboxUnit(ok(["systemctl", "cat", from]), {
			execStart,
			stdout: out,
			stderr: err,
		}),
	);
	execFileSync(
		"docker",
		["exec", "-i", container, "tee", `${UNITS}/${name}.service`],
		{ input: unit, stdio: ["pipe", "ignore", "pipe"] },
	);
	try {
		ok(["systemctl", "daemon-reload"]);
		const r = run(["systemctl", "start", `${name}.service`]);
		if (r.status !== 0)
			throw new Error(
				`${name} (the sandbox of ${from}) failed: ${r.err}\n${run(["cat", err]).out}\n${run(["journalctl", "-u", name, "--no-pager", "-n", "30"]).out}`,
			);
		return cat(out);
	} finally {
		run(["rm", "-f", `${UNITS}/${name}.service`, out, err]);
		run(["systemctl", "daemon-reload"]);
	}
}

const spec = (name: string, server: string) => ({
	name,
	server,
	export: NFS_EXPORT,
	version: "3" as const,
	readOnly: false,
});

const cleanShares = () =>
	sh(
		`for n in nas p1idle; do systemctl disable --now mnt-neo-$n.automount mnt-neo-$n.mount 2>/dev/null || true; umount -l /mnt/neo/$n 2>/dev/null || true; rm -f ${UNITS}/mnt-neo-$n.mount ${UNITS}/mnt-neo-$n.automount; rmdir /mnt/neo/$n 2>/dev/null || true; done; systemctl daemon-reload; true`,
	);

describe.skipIf(skipNfs !== null)(
	"the data sources of the process overview",
	() => {
		let work = "";
		let server = "";

		beforeAll(async () => {
			work = mkdtempSync(join(tmpdir(), "neo-p1-"));
			const release = join(work, "release");
			mkdirSync(release);
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", release]);
			ok(["rm", "-rf", remote]);
			ok(["mkdir", "-p", remote]);
			execFileSync("docker", ["cp", `${release}/.`, `${container}:${remote}/`]);
			// As on a real host, so that a mount systemd makes later shows up in the helper's sandbox (see nas-mount.test.ts).
			sh("mount --make-rshared /");
			const result = install(remote);
			if (result.status !== 0)
				throw new Error(
					`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
				);
			server = startNfsServer().address;
			ensureDockerHost();
			cleanShares();
			// neod's own share check, and whatever else of neod looks at mounts, must not count as the measuring's requests.
			// The helper is socket activated and answers without neod.
			ok(["systemctl", "stop", "neo.service"]);

			const local = join(work, "fixtures");
			cpSync(
				join(root, "tests/integration-real/fixtures/process-sources"),
				join(local, "tests/integration-real/fixtures/process-sources"),
				{ recursive: true },
			);
			cpSync(
				join(root, "tests/support/process-sources.ts"),
				join(local, "tests/support/process-sources.ts"),
			);
			writeFileSync(join(local, "package.json"), '{ "type": "module" }\n');
			ok(["rm", "-rf", DIR]);
			ok(["mkdir", "-p", DIR]);
			copyDirInto(local, DIR);
			ok(["chmod", "-R", "u=rwX,go=rX", DIR]);

			await neo.call("mount.write", { spec: spec("nas", server) });
			await neo.call("mount.start", { name: "nas" });
		}, 30 * 60_000);

		afterAll(async () => {
			for (const program of programs) await program.stop().catch(() => {});
			thawNfsServer();
			run(["systemctl", "stop", SLEEPERS]);
			run(["docker", "rm", "-f", BOX]);
			if (run(["which", "docker"]).status === 0) cleanupInnerDocker();
			cleanShares();
			run(["rm", "-rf", DIR, remote]);
			onServer(["bash", "-c", `rm -rf ${NFS_EXPORT}/p1-*`]);
			run(["systemctl", "start", "neo.service"]);
			rmSync(work, { recursive: true, force: true });
		}, 300_000);

		it("records the kernel under test, and the parsers read its real files", async () => {
			const stats = nfs();
			log("environment", {
				kernel: ok(["uname", "-r"]).trim(),
				arch: ok(["uname", "-m"]).trim(),
				debian: cat("/etc/debian_version").trim(),
				pageSize: ok(["getconf", "PAGESIZE"]).trim(),
				dirtyExpireCentisecs: cat("/proc/sys/vm/dirty_expire_centisecs").trim(),
				dirtyWritebackCentisecs: cat(
					"/proc/sys/vm/dirty_writeback_centisecs",
				).trim(),
				sysctlFilesThatSetDirty: sh(
					"grep -rs '^vm\\.dirty' /etc/sysctl.conf /etc/sysctl.d /usr/lib/sysctl.d || true",
				).trim(),
				mount: ok([
					"findmnt",
					"-no",
					"FSTYPE,OPTIONS",
					"-t",
					"nfs",
					POINT,
				]).trim(),
				ops: opCounts(stats.entry),
				bytes: stats.raw.bytes,
			});
			for (const op of [
				"READ",
				"WRITE",
				"COMMIT",
				"GETATTR",
				"ACCESS",
				"LOOKUP",
				"FSSTAT",
				"READDIR",
				"READDIRPLUS",
			])
				expect(
					stats.entry.ops[op],
					claim("3.2", `mountstats has a per-op line ${op}`, stats.entry.ops),
				).toBeDefined();
		}, 120_000);

		it("3.1/3.2: a write through NFS counts for the writing process at once, and reaches the NAS counters later", async () => {
			const w = await ensureWriter();
			await quiet();
			const io0 = io(w.pid);
			const ms0 = nfs();
			const started = Date.now();
			w.send();
			await w.next("done", 120_000);
			const io1 = io(w.pid);
			const ms1 = nfs();
			const info = parseFdinfo(cat(`/proc/${w.pid}/fdinfo/${w.ready.fd}`));
			log("case1-written", {
				io: { before: io0.raw, after: io1.raw },
				mountstats: { before: ms0.raw, rightAfter: ms1.raw },
				fdinfo: info,
			});
			expect(
				io1.writeBytes - io0.writeBytes,
				claim(
					"3.1",
					"write_bytes is added to the writer when it writes (NFS)",
					{
						before: io0.raw,
						after: io1.raw,
					},
				),
			).toBeGreaterThanOrEqual(32 * MIB);
			expect(info?.pos, claim("3.3", "pos moves for write() users", info)).toBe(
				32 * MIB,
			);

			let later = ms1;
			while (
				later.serverWrite - ms0.serverWrite < 32 * MIB &&
				Date.now() - started < 120_000
			) {
				await sleep(1000);
				later = nfs();
			}
			const delayMs = Date.now() - started;
			const io2 = io(w.pid);
			const numbers = {
				delayMs,
				sentRightAfterWrite: ms1.serverWrite - ms0.serverWrite,
				serverWrite: later.serverWrite - ms0.serverWrite,
				writeOpBytesSent: opBytesDelta(ms0.entry, later.entry, "WRITE", "sent"),
				ops: raised(ms0, later),
				io: { rightAfter: io1.raw, afterWriteBack: io2.raw },
				mountstats: { before: ms0.raw, after: later.raw },
			};
			log("case1-written-back", numbers);
			expect(
				numbers.sentRightAfterWrite,
				claim(
					"3.1",
					"the NAS gets written data later: it had not arrived when the write returned",
					numbers,
				),
			).toBeLessThan(16 * MIB);
			expect(
				numbers.serverWrite,
				claim("3.2", "mountstats counts the bytes sent to the NAS", numbers),
			).toBeGreaterThanOrEqual(32 * MIB);
			expect(
				numbers.writeOpBytesSent,
				claim("3.2", "the WRITE operation's bytes hold the data", numbers),
			).toBeGreaterThanOrEqual(32 * MIB);
			expect(
				delayMs,
				claim("3.1", "the NAS gets written data usually within 30 s", numbers),
			).toBeLessThanOrEqual(60_000);
			expect(
				io2.writeBytes - io1.writeBytes,
				claim("3.1", "the write-back is not counted a second time", numbers),
			).toBeLessThan(MIB);
		}, 420_000);

		it("3.1/3.2: a read from the NAS counts for the reader, a read from memory does not", async () => {
			seed("dd if=/dev/urandom of=$E/p1-read bs=1M count=32 status=none");
			const reader = await start("reader.mjs", `${POINT}/p1-read`);
			dropCaches();
			// The reader's own program back into the page cache: loading it would count in its read_bytes too.
			sh(`cat ${NODE} > /dev/null`);
			await quiet();
			const io0 = io(reader.pid);
			const ms0 = nfs();
			reader.send();
			const first = await reader.next("done", 120_000);
			const io1 = io(reader.pid);
			const ms1 = nfs();
			const info = parseFdinfo(cat(`/proc/${reader.pid}/fdinfo/${first.fd}`));
			reader.send();
			const second = await reader.next("done", 120_000);
			const io2 = io(reader.pid);
			const ms2 = nfs();
			await stop(reader);
			const numbers = {
				bytesRead: [first.bytes, second.bytes],
				fromNas: {
					readBytes: io1.readBytes - io0.readBytes,
					serverRead: ms1.serverRead - ms0.serverRead,
					readOpBytesRecv: opBytesDelta(ms0.entry, ms1.entry, "READ", "recv"),
				},
				fromMemory: {
					readBytes: io2.readBytes - io1.readBytes,
					serverRead: ms2.serverRead - ms1.serverRead,
					rchar: io2.rchar - io1.rchar,
					ops: raised(ms1, ms2),
				},
				io: { before: io0.raw, afterFirst: io1.raw, afterSecond: io2.raw },
				mountstats: {
					before: ms0.raw,
					afterFirst: ms1.raw,
					afterSecond: ms2.raw,
				},
			};
			log("case2-read", numbers);
			expect(
				numbers.fromNas.readBytes,
				claim(
					"3.1",
					"an NFS read that goes to the NAS is in read_bytes",
					numbers,
				),
			).toBeGreaterThanOrEqual(30 * MIB);
			expect(
				numbers.fromNas.serverRead,
				claim("3.2", "mountstats counts the bytes read from the NAS", numbers),
			).toBeGreaterThanOrEqual(30 * MIB);
			expect(
				numbers.fromNas.readOpBytesRecv,
				claim("3.2", "the READ operation's bytes hold the data", numbers),
			).toBeGreaterThanOrEqual(30 * MIB);
			expect(info?.pos, claim("3.3", "pos moves for read() users", info)).toBe(
				32 * MIB,
			);
			expect(
				numbers.fromMemory.readBytes,
				claim(
					"3.1",
					"a read from the page cache is not in read_bytes",
					numbers,
				),
			).toBeLessThan(MIB);
			expect(
				numbers.fromMemory.serverRead,
				claim(
					"3.1",
					"a read from the page cache does not reach the NAS",
					numbers,
				),
			).toBeLessThan(MIB);
			expect(
				numbers.fromMemory.rchar,
				claim("3.1", "rchar counts every read(), cached ones too", numbers),
			).toBeGreaterThanOrEqual(32 * MIB);
		}, 420_000);

		it("finding against 3.1: what a process wrote and ended is added to its parent when the parent reaps it", async () => {
			const parent = await start(
				"writer.mjs",
				"--spawn",
				`${POINT}/p1-child`,
				"8",
			);
			await quiet();
			const io0 = io(parent.pid);
			const ms0 = nfs();
			const stat0 = cat(`/proc/${parent.pid}/stat`);
			parent.send();
			const done = await parent.next("done", 120_000);
			const ms1 = nfs();
			const io1 = io(parent.pid);
			const stat1 = cat(`/proc/${parent.pid}/stat`);
			// minflt and cminflt of the child (fields 10 and 11), and cminflt of the parent (field 11)
			const childStat = parseStat(
				String(done.childStat ?? ""),
				Number(done.childPid),
			);
			const childFaults =
				(childStat?.minflt ?? Number.NaN) + (childStat?.cminflt ?? Number.NaN);
			const parentChildFaults = [stat0, stat1].map(
				(line) => parseStat(line, parent.pid)?.cminflt ?? Number.NaN,
			);
			const childAlive =
				run(["test", "-e", `/proc/${done.childPid}`]).status === 0;
			await stop(parent);
			const numbers = {
				child: { pid: done.childPid, status: done.status, stderr: done.stderr },
				childAlive,
				parentWriteBytes: io1.writeBytes - io0.writeBytes,
				serverWrite: ms1.serverWrite - ms0.serverWrite,
				parentIo: { before: io0.raw, after: io1.raw },
				mountstats: { before: ms0.raw, after: ms1.raw },
				parentStat: { before: stat0.trim(), after: stat1.trim() },
				childFaults,
				parentChildFaults,
			};
			log("case-reaped-child", numbers);
			expect(done.status, JSON.stringify(numbers)).toBe(0);
			expect(childAlive).toBe(false);
			expect(
				numbers.serverWrite,
				claim("3.1", "NFS flushes on close(), at the latest", numbers),
			).toBeGreaterThanOrEqual(8 * MIB);
			expect(
				numbers.parentWriteBytes,
				`design 3.1 says "processes that start and end between two looks are lost (their parent's counters do not include them)". ` +
					"kernel/exit.c (wait_task_zombie, task_io_accounting_add(&psig->ioac, &sig->ioac)) says they ARE included. " +
					`This expects the kernel's behaviour; if it fails, the design's sentence holds. Measured: ${JSON.stringify(numbers)}`,
			).toBeGreaterThanOrEqual(8 * MIB);
			// D2: the witness that a child was added. The child's faults at its end are at least those it printed.
			expect(childFaults, JSON.stringify(numbers)).toBeGreaterThan(0);
			expect(
				(parentChildFaults[1] ?? 0) - (parentChildFaults[0] ?? 0),
				claim(
					"3.1.1 rule 5 (D2)",
					"the kernel adds a reaped child's minor page faults to the parent's cmin_flt (stat field 11)",
					numbers,
				),
			).toBeGreaterThanOrEqual(childFaults);
		}, 420_000);

		it("3.1: listing folders and checking files is not in read_bytes, and shows as listings and checks", async () => {
			seed(
				"rm -rf $E/p1-meta; for d in $(seq 20); do mkdir -p $E/p1-meta/d$d; for f in $(seq 100); do : > $E/p1-meta/d$d/f$f; done; done",
			);
			// find prints its own counters before it ends: `-exec ... +` runs the shell while find is still there.
			const find = (dir: string) =>
				ok([
					"find",
					dir,
					"-type",
					"f",
					"-exec",
					"sh",
					"-c",
					"cat /proc/$PPID/io",
					"sh",
					"{}",
					"+",
				]);
			// Warm-up on a local folder: find, sh, cat and their libraries come into the page cache, so that loading them does
			// not count as find's disk reads below.
			find("/etc/ssh");
			await quiet();
			const ms0 = nfs();
			const out = find(`${POINT}/p1-meta`);
			const ms1 = nfs();
			const text = `rchar:${out.split("rchar:").at(-1)}`;
			const counters = parseProcIo(text);
			const files = Number(sh(`find ${POINT}/p1-meta -type f | wc -l`).trim());
			const ops = raised(ms0, ms1);
			const numbers = {
				files,
				findIo: text,
				ops,
				listings: sumOf(ops, ["READDIR", "READDIRPLUS"]),
				checks: sumOf(ops, ["GETATTR", "ACCESS", "LOOKUP"]),
				listingBytesReceived:
					opBytesDelta(ms0.entry, ms1.entry, "READDIR", "recv") +
					opBytesDelta(ms0.entry, ms1.entry, "READDIRPLUS", "recv"),
				serverRead: ms1.serverRead - ms0.serverRead,
				mountstats: { before: ms0.raw, after: ms1.raw },
			};
			log("case3-metadata", numbers);
			expect(files).toBe(2000);
			expect(
				numbers.listings,
				claim("3.2", "listing folders shows as folder listings", numbers),
			).toBeGreaterThan(0);
			expect(
				numbers.checks,
				claim("3.2", "looking up files shows as checks", numbers),
			).toBeGreaterThan(0);
			expect(
				ops.READ ?? 0,
				claim("3.2", "a listing is no data request", numbers),
			).toBe(0);
			expect(
				counters?.readBytes,
				claim(
					"3.1",
					"stat, readdir and lookups do not count in read_bytes",
					numbers,
				),
			).toBeLessThan(64 * 1024);
		}, 420_000);

		it("3.3/3.5: a container's file is found by mount id, not by the link text, and its NFS traffic is in no io.stat", async () => {
			const holder = await ensureHostHolder();
			await quiet();
			const ms0 = nfs();
			const pid = await ensureBox();
			const ms1 = nfs();
			const link = linkOf(`/proc/${pid}/fd/3`);
			const info = parseFdinfo(cat(`/proc/${pid}/fdinfo/3`));
			const mountinfo = parseMountinfo(cat(`/proc/${pid}/mountinfo`));
			const share = parseMountinfo(cat("/proc/1/mountinfo")).find(
				(m) => m.mountPoint === POINT && /^nfs4?$/.test(m.fstype),
			);
			const mount = mountinfo.find((m) => m.id === info?.mntId);
			const cgroup = boxCgroup(pid);
			const ioStat = () => run(["cat", `${cgroup}/io.stat`]);
			const afterNfs = ioStat();
			const counters = io(pid);
			const pids = boxPids(pid);
			const holders: { pid: number; comm: string }[] = JSON.parse(
				ok([
					NODE,
					`${FIXTURES}/old-holders.mjs`,
					"/opt/neo/current/app/dist/helper/mounts.js",
					POINT,
				]),
			);
			// Control for the io.stat claim: a write to the container's own disk, which has a block device.
			ok([
				"docker",
				"exec",
				BOX,
				"dd",
				"if=/dev/zero",
				"of=/p1-local",
				"bs=1M",
				"count=8",
				"conv=fsync",
			]);
			const afterLocal = ioStat();
			// What the walk of design 3.3 makes of it, and what Docker knows about the same mount.
			const walked = readAll("files", 1).holders.find((h) => h.pid === pid);
			const bind = (
				JSON.parse(
					ok(["docker", "inspect", "--format", "{{json .Mounts}}", BOX]),
				) as { Source: string; Destination: string }[]
			).find((m) => m.Destination === "/data");
			const numbers = {
				link,
				fdinfo: info,
				mountinfoLine: cat(`/proc/${pid}/mountinfo`)
					.split("\n")
					.find((l) => l.startsWith(`${info?.mntId} `)),
				mount,
				share,
				sharePathByTheDesignsWalk: walked?.sharePath,
				dockerMount: bind,
				cgroup,
				ioStat: {
					afterNfsRead: afterNfs.out || afterNfs.err,
					// Empty here as well means the io controller reports nothing in this target: the NFS line's absence then
					// says nothing.
					afterLocalWrite: afterLocal.out || afterLocal.err,
				},
				serverRead: ms1.serverRead - ms0.serverRead,
				shellIo: counters.raw,
				containerPids: pids,
				hostHolderPid: holder.pid,
				findHolders: holders,
			};
			log("case4-container", numbers);
			expect(
				link,
				claim(
					"3.3",
					"a link names the path inside the process's namespace",
					numbers,
				),
			).toBe("/data/f");
			expect(
				mount,
				claim(
					"3.3",
					"fdinfo's mnt_id is in the process's mountinfo, with the share's device",
					numbers,
				),
			).toMatchObject({ dev: share?.dev, mountPoint: "/data" });
			expect(
				[mount?.root, walked?.sharePath],
				`design 3.3 step 3 says "the share path is the mount's root plus the rest of the link". That is WRONG for NFS: the ` +
					`kernel prints "/" as the root of every NFS mount, also of a bind of a sub folder (fs/nfs/super.c, nfs_show_path), ` +
					`so the walk gives "/f" for the file "/p1-sub/f". This expects the kernel's behaviour; if it fails, the design's ` +
					`step holds. Measured: ${JSON.stringify(numbers)}`,
			).toEqual(["/", "/f"]);
			// The correction's data source: Docker's mount list of the container gives the folder that was bound.
			expect(
				`${bind?.Source.slice(POINT.length)}${link.slice((bind?.Destination ?? "").length)}`,
				claim(
					"3.3 (corrected)",
					"for a container, Docker's Source and Destination give the share path",
					numbers,
				),
			).toBe("/p1-sub/f");
			expect(
				numbers.serverRead,
				claim(
					"3.2",
					"a container's traffic is in the share's counters",
					numbers,
				),
			).toBeGreaterThanOrEqual(7 * MIB);
			expect(
				counters.readBytes,
				claim(
					"3.1",
					"NFS reads inside a container count (here the shell's reaped dd)",
					numbers,
				),
			).toBeGreaterThanOrEqual(7 * MIB);
			expect(
				afterNfs.out.split("\n").filter((l) => l.startsWith(`${share?.dev} `)),
				claim("3.5", "NAS traffic is never in cgroup io.stat", numbers),
			).toEqual([]);
			expect(
				holders.map((h) => h.pid),
				`control: findHolders sees a host process with a file on the share: ${JSON.stringify(numbers)}`,
			).toContain(holder.pid);
			// Its link reads /data/f, no path of the share: it is found by the device of its mount.
			expect(
				holders.map((h) => h.pid),
				claim(
					"3.3",
					"findHolders names a container that holds the share through a bind mount",
					numbers,
				),
			).toContain(pid);
		}, 600_000);

		it("3.3: proc.files of the installed helper names a host program and a container on a mounted share, each with its mount's source", async () => {
			const holder = await ensureHostHolder();
			const pid = await ensureBox();
			// A second share that is set up (automount) but not mounted.
			await neo.call("mount.write", { spec: spec("p1idle", server) });
			try {
				const share = parseMountinfo(cat("/proc/1/mountinfo")).find(
					(m) => m.mountPoint === POINT && /^nfs4?$/.test(m.fstype),
				);
				const source = `${server}:${NFS_EXPORT}`;
				const out = await neo.call("proc.files", {
					shares: ["nas", "p1idle"],
				});
				const held = (of: number) => out.holders.find((h) => h.pid === of);
				const numbers = {
					shares: out.shares,
					host: held(holder.pid),
					container: held(pid),
					fdsRead: out.fdsRead,
					truncated: out.truncated,
				};
				log("case-proc-files", numbers);
				expect(
					out.shares,
					claim(
						"3.3",
						"the helper gives each share's device and source, and null for one that is not mounted",
						numbers,
					),
				).toEqual([
					{ name: "nas", device: share?.dev, source },
					{ name: "p1idle", device: null, source: null },
				]);
				expect(
					held(holder.pid),
					claim(
						"3.3",
						"a host program's file open for reading is on the share",
						numbers,
					),
				).toMatchObject({
					startTime: parseStat(cat(`/proc/${holder.pid}/stat`), holder.pid)
						?.startTime,
					device: share?.dev,
					files: expect.arrayContaining([
						expect.objectContaining({
							mountPoint: POINT,
							below: "/p1-hold",
							kind: "file",
							access: "read",
							deleted: false,
							source,
						}),
					]),
				});
				expect(
					held(pid),
					claim(
						"3.3 (13)",
						"a container's file is given with its own mount point, the path below it and the folder that was bound as the source",
						numbers,
					),
				).toMatchObject({
					device: share?.dev,
					files: expect.arrayContaining([
						expect.objectContaining({
							fd: 3,
							mountPoint: "/data",
							below: "/f",
							kind: "file",
							access: "read",
							deleted: false,
							source: `${source}/p1-sub`,
						}),
					]),
				});
				expect(out.truncated, JSON.stringify(numbers)).toBe(false);
				expect(
					run(["findmnt", "-n", "-t", "nfs", "/mnt/neo/p1idle"]).status,
					claim("8", "asking does not mount a share", numbers),
				).not.toBe(0);
			} finally {
				await neo.call("mount.remove", { name: "p1idle" });
			}
		}, 600_000);

		it("3.3: what the links say for a folder, a working folder, a pread() user and a file deleted on NFS", async () => {
			seed(
				"mkdir -p $E/p1-dir; head -c 8192 /dev/zero > $E/p1-pread; echo gone > $E/p1-gone",
			);
			const folder = await start("hold.mjs", "--dir", `${POINT}/p1-dir`);
			const positional = await start(
				"hold.mjs",
				"--pread",
				`${POINT}/p1-pread`,
			);
			const deleted = await start("hold.mjs", `${POINT}/p1-gone`);
			ok(["rm", `${POINT}/p1-gone`]);
			const out = readAll("files", 1);
			const of = (p: Program) => out.holders.filter((h) => h.pid === p.pid);
			const numbers = {
				oDirectory: out.oDirectory,
				folder: of(folder),
				pread: of(positional),
				deleted: of(deleted),
			};
			log("case-links", numbers);
			for (const p of [folder, positional, deleted]) await stop(p);

			const folderFd = numbers.folder.find((h) => h.kind === "fd");
			expect(folderFd?.sharePath, JSON.stringify(numbers)).toBe("/p1-dir");
			expect(
				(folderFd?.flags ?? 0) & out.oDirectory,
				claim(
					"D1",
					"a folder is told apart by O_DIRECTORY in fdinfo flags",
					numbers,
				),
			).not.toBe(0);
			expect(
				numbers.folder.find((h) => h.kind === "cwd")?.sharePath,
				claim("3.3", "the working folder is found by mount point", numbers),
			).toBe("/p1-dir");
			expect(
				numbers.pread[0]?.pos,
				claim("3.3", "pos does not move for pread() users", numbers),
			).toBe(0);
			expect(
				numbers.deleted[0]?.link,
				`design 5.1 shows "(deleted)" for a deleted file, read from the link's " (deleted)" suffix. On NFS the client renames ` +
					`an open file to .nfsXXXX instead (fs/nfs/dir.c, nfs_sillyrename): no suffix, and the name is gone. Measured: ${JSON.stringify(numbers)}`,
			).toMatch(/^\/mnt\/neo\/nas\/\.nfs[0-9a-f]+$/);
		}, 420_000);

		it("3.3/8: reading all of this sends the NAS nothing, mounts nothing, and does not hang with a frozen server", async () => {
			const w = await ensureWriter();
			const holder = await ensureHostHolder();
			const pid = await ensureBox();
			const known = [w.pid, holder.pid, pid];
			const found = (out: ReadAll) =>
				known.filter((p) => out.holders.some((h) => h.pid === p));
			const idleMounted = () =>
				run(["findmnt", "-n", "-t", "nfs", "/mnt/neo/p1idle"]).status === 0;
			// A second share that is set up (automount) but not mounted.
			await neo.call("mount.write", { spec: spec("p1idle", server) });
			expect(idleMounted()).toBe(false);

			await quiet();
			const before = nfs();
			await sleep(8000);
			const control = nfs();
			const out = readAll("all", 20, "nas,p1idle");
			const after = nfs();
			const numbers = {
				controlWindow: raised(before, control),
				during20Rounds: raised(control, after),
				serverRead: after.serverRead - control.serverRead,
				serverWrite: after.serverWrite - control.serverWrite,
				roundMs: out.rounds.map((r) => r.ms),
				shares: out.shares,
				holders: out.holders.map((h) => [h.pid, h.comm, h.kind, h.sharePath]),
				idleShareMountedAfter: idleMounted(),
			};
			log("case5-no-touch", numbers);
			expect(
				numbers.controlWindow,
				`the share is not idle without the measuring, so the next expectation says nothing: ${JSON.stringify(numbers)}`,
			).toEqual({});
			expect(
				numbers.during20Rounds,
				claim(
					"8",
					"reading these kernel tables sends no request to the NAS",
					numbers,
				),
			).toEqual({});
			expect([numbers.serverRead, numbers.serverWrite]).toEqual([0, 0]);
			expect(found(out), JSON.stringify(numbers)).toEqual(known);
			expect(
				numbers.idleShareMountedAfter,
				claim("8", "an automount that is not mounted stays unmounted", numbers),
			).toBe(false);
			await neo.call("mount.remove", { name: "p1idle" });

			freezeNfsServer();
			try {
				const stalled = await neo.call("mount.status", { name: "nas" });
				const started = Date.now();
				const frozen = readAll("all", 1);
				const wallMs = Date.now() - started;
				const still = await neo.call("mount.status", { name: "nas" });
				const measured = {
					statusBefore: stalled.state,
					statusAfter: still.state,
					roundMs: frozen.rounds[0]?.ms,
					wallMsWithNodeStart: wallMs,
					holders: frozen.holders.length,
				};
				log("case5-frozen", measured);
				expect(
					[stalled.state, still.state],
					`control: the server was not frozen, the round proves nothing: ${JSON.stringify(measured)}`,
				).toEqual(["stalled", "stalled"]);
				expect(
					measured.roundMs,
					claim(
						"8",
						"with the NAS frozen every read still finishes within 2 s",
						measured,
					),
				).toBeLessThan(2000);
				expect(found(frozen), JSON.stringify(measured)).toEqual(known);
			} finally {
				thawNfsServer();
				let state = "";
				for (let i = 0; i < 60 && state !== "mounted"; i++) {
					state = (await neo.call("mount.status", { name: "nas" })).state;
					if (state !== "mounted") await sleep(3000);
				}
			}
		}, 600_000);

		it("6: inside the helper's sandbox every process and every file on the share is seen, and CAP_SYS_PTRACE is why", async () => {
			const w = await ensureWriter();
			const holder = await ensureHostHolder();
			const pid = await ensureBox();
			const known = [w.pid, holder.pid, ...boxPids(pid)];
			const command = `${NODE} ${readAllArgs("all", 1).join(" ")}`;
			const plain = readAll("all", 1);
			const ms0 = nfs();
			const inside: ReadAll = JSON.parse(
				runSandboxed("neo-p1-sandbox", "neo-helper.service", command),
			);
			const ms1 = nfs();
			const without: ReadAll = JSON.parse(
				runSandboxed("neo-p1-sandbox", "neo-helper.service", command, (unit) =>
					unit.replace(/^(CapabilityBoundingSet=.*) CAP_SYS_PTRACE/m, "$1"),
				),
			);
			const alive = new Set(
				ok(["ls", "/proc"])
					.split("\n")
					.filter((e) => /^\d+$/.test(e))
					.map(Number),
			);
			const files = (out: ReadAll) =>
				out.holders
					.filter((h) => known.includes(h.pid))
					.map(
						(h) =>
							`${h.pid} ${h.kind} ${h.fd ?? "-"} ${h.link} mnt ${h.mntId} ${h.sharePath}`,
					);
			const ptrace = (out: ReadAll) =>
				(BigInt(`0x${out.self.capBnd}`) & (1n << 19n)) !== 0n;
			const numbers = {
				self: { plain: plain.self, inside: inside.self, without: without.self },
				files: {
					plain: files(plain),
					inside: files(inside),
					without: files(without),
				},
				ioNotReadInside: plain.ioReadable.filter(
					(p) => alive.has(p) && !inside.ioReadable.includes(p),
				),
				ioDeniedInside: inside.ioDenied,
				ioDeniedWithoutPtrace: without.ioDenied.slice(0, 10),
				processes: {
					plain: plain.rounds[0]?.pids,
					inside: inside.rounds[0]?.pids,
				},
				// Recorded, not asserted: starting a sandboxed unit makes systemd set up a mount namespace, NAS share and all.
				nasRequestsWhileTheUnitStartedAndRan: raised(ms0, ms1),
			};
			log("case6-sandbox", numbers);
			expect(
				[inside.self.seccomp, ptrace(inside), ptrace(without)],
				`control: the run was not inside the sandbox it claims: ${JSON.stringify(numbers)}`,
			).toEqual(["2", true, false]);
			expect(
				inside.shares,
				claim("3.3", "/proc/1/mountinfo is readable in the sandbox", numbers),
			).toEqual(plain.shares);
			expect(
				files(plain).length,
				JSON.stringify(numbers),
			).toBeGreaterThanOrEqual(3);
			expect(
				files(inside),
				claim(
					"D1/6",
					"the helper's sandbox sees every file on the share",
					numbers,
				),
			).toEqual(files(plain));
			expect(
				[numbers.ioNotReadInside, inside.ioDenied],
				claim("3.1", "the helper reads every process's io", numbers),
			).toEqual([[], []]);
			expect(
				without.ioDenied.length,
				claim(
					"3.1",
					"without CAP_SYS_PTRACE root cannot read another process's io",
					numbers,
				),
			).toBeGreaterThan(0);
		}, 600_000);

		it("3.2: what neod's once-a-minute share check asks the NAS", async () => {
			await quiet();
			const probe = async () => {
				const before = nfs();
				const status = await neo.call("mount.status", { name: "nas" });
				await sleep(1000);
				return { state: status.state, ops: raised(before, nfs()) };
			};
			const first = await probe();
			// neod asks once a minute: by then the client's cached attributes have expired.
			await sleep(61_000);
			const later = await probe();
			log("case7-probe", { first, aMinuteLater: later });
			for (const result of [first, later]) {
				expect(result.state).toBe("mounted");
				expect(
					result.ops.FSSTAT ?? 0,
					claim("3.2", "one probe sends FSSTAT", { first, later }),
				).toBeGreaterThan(0);
				expect(
					Object.keys(result.ops).filter((op) => !CHECK_OPS.has(op)),
					claim("3.2", "one probe sends checks only, no data and no listing", {
						first,
						later,
					}),
				).toEqual([]);
			}
		}, 420_000);

		it("7: what one pass over 300 more processes costs", async () => {
			ok([
				"systemd-run",
				"--quiet",
				`--unit=${SLEEPERS}`,
				"bash",
				"-c",
				// no `$`: systemd would try to expand it in the command line
				"for i in {1..300}; do sleep 900 & done; wait",
			]);
			try {
				let count = 0;
				for (let i = 0; i < 60 && count < 300; i++) {
					count = Number(run(["pgrep", "-c", "-x", "sleep"]).out.trim());
					if (count < 300) await sleep(1000);
				}
				await ensureHostHolder();
				const statio = readAll("statio", 10);
				const files = readAll("files", 10);
				const mean = (values: number[]) =>
					Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) /
					10;
				const cost = (out: ReadAll) => ({
					pids: out.rounds[0]?.pids,
					ms: out.rounds.map((r) => r.ms),
					cpuMs: out.rounds.map((r) => r.cpuMs),
					meanMs: mean(out.rounds.map((r) => r.ms)),
					meanCpuMs: mean(out.rounds.map((r) => r.cpuMs)),
					lastRound: out.rounds.at(-1),
				});
				const numbers = {
					cpus: ok(["nproc"]).trim(),
					statAndIo: cost(statio),
					shareFiles: cost(files),
				};
				log("case8-cost", numbers);
				expect(statio.rounds[0]?.pids, JSON.stringify(numbers)).toBeGreaterThan(
					300,
				);
				expect(
					numbers.statAndIo.meanCpuMs,
					claim("7", "a stat+io pass over 300 processes is cheap", numbers),
				).toBeLessThan(250);
			} finally {
				run(["systemctl", "stop", SLEEPERS]);
			}
		}, 600_000);

		it("3.4: ss as neo, in neod's sandbox, has the byte counts and socket inodes of other users' TCP sockets", async () => {
			const receiver = await start("tcp-pair.mjs", "server", "8");
			const port = Number(receiver.ready.port);
			const sender = await start("tcp-pair.mjs", "client", String(port), "8");
			await receiver.next("received", 60_000);
			const sent = await sender.next("sent", 60_000);
			const senderPort = Number(sent.localPort);
			await sleep(1000);
			// Some NFS traffic, so that the kernel's connection to the server is open.
			await neo.call("mount.status", { name: "nas" });
			const families = ok([
				"systemctl",
				"show",
				"-p",
				"RestrictAddressFamilies",
				"neo.service",
			]).trim();
			const likePlan = ok([
				"systemd-run",
				"-q",
				"--wait",
				"--pipe",
				"-p",
				"User=neo",
				"-p",
				"ProtectProc=invisible",
				"-p",
				"RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
				"/usr/bin/ss",
				"-tinHOe",
			]);
			const asNeod = runSandboxed(
				"neo-p1-ss",
				"neo.service",
				"/usr/bin/ss -tinHOe",
			);
			const asRoot = ok(["/usr/bin/ss", "-tinHOe"]);
			const inodes = (links: string) =>
				[...links.matchAll(/^socket:\[(\d+)\]$/gm)].map((m) => Number(m[1]));
			const held = (pid: number) =>
				inodes(sh(`find /proc/${pid}/fd -type l -printf '%l\\n'`));
			const everyHeld = new Set(
				inodes(
					sh(
						"find /proc/[0-9]*/fd -type l -printf '%l\\n' 2>/dev/null || true",
					),
				),
			);
			const lines = (text: string, p: number) =>
				text.split("\n").filter((l) => l.includes(`:${p} `));
			const view = (text: string) => {
				const sockets = parseSs(text);
				const find = (local: number, peer: number): SsSocket | undefined =>
					sockets.find((s) => s.localPort === local && s.peerPort === peer);
				return {
					received: find(port, senderPort),
					sent: find(senderPort, port),
					nfs: sockets.filter((s) => s.peerPort === 2049),
				};
			};
			const numbers = {
				families,
				senderInodes: held(sender.pid),
				receiverInodes: held(receiver.pid),
				raw: {
					asNeoThreeProperties: lines(likePlan, port),
					asNeodFullSandbox: lines(asNeod, port),
					asRoot: lines(asRoot, port),
					nfsConnection: lines(asRoot, 2049),
				},
			};
			log("case9-ss", numbers);
			await stop(sender);
			await stop(receiver);

			expect(
				families,
				claim("3.4", "neod's unit allows AF_NETLINK", numbers),
			).toContain("AF_NETLINK");
			for (const text of [likePlan, asNeod]) {
				const seen = view(text);
				expect(
					seen.received?.bytesReceived ?? 0,
					claim(
						"3.4",
						"an unprivileged ss shows tcp_info of other users' sockets (bytes_received)",
						numbers,
					),
				).toBeGreaterThanOrEqual(8 * MIB);
				expect(
					seen.sent?.bytesAcked ?? 0,
					claim("3.4", "and bytes_acked of the sending side", numbers),
				).toBeGreaterThanOrEqual(8 * MIB);
				expect(
					[
						numbers.receiverInodes.includes(seen.received?.ino ?? -1),
						numbers.senderInodes.includes(seen.sent?.ino ?? -1),
					],
					claim(
						"3.4",
						"ss's ino: is the socket:[n] of the process's fd",
						numbers,
					),
				).toEqual([true, true]);
				expect(
					seen.nfs.length,
					claim("3.4", "the NFS connection is in neod's ss list", numbers),
				).toBeGreaterThan(0);
				expect(
					seen.nfs.filter((s) => everyHeld.has(s.ino ?? -1)),
					claim(
						"3.4",
						"the kernel's NFS connection belongs to no process",
						numbers,
					),
				).toEqual([]);
			}
		}, 420_000);
	},
);

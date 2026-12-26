import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type MountstatsEntry,
	opsRaised,
	parseMountstats,
} from "../support/process-sources.js";
import {
	container,
	copyTrpcWs,
	ok,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import {
	NFS_EXPORT,
	nfsSkipReason,
	onServer,
	startNfsServer,
	thawNfsServer,
} from "./nfs-server.js";
import { ORIGIN, setEnv } from "./vm-api.js";

// The history of the process overview on a real host: neod's own sampler and recorder against the installed neo-helper and
// the kernel's /proc, with a NAS share. What it costs when nothing happens, and what it says about three programs: one that
// writes to the share, a shell that only stands on it while its short children read, and one that lists folders. And what
// it says of two programs that talk over TCP, with `ss` run by neod and `proc.sockets` by the helper.
// The rows are read from neod's database. Every measured number is logged in a line that starts with `P5 `.
//
// Not proven here: Debian 13's own kernel (the runner's is used), and a week of rows.

const remote = `/var/tmp/neo-process-history-${process.pid}`;
const DIR = "/opt/neo-p5-test";
const NODE = "/opt/neo/node/bin/node";
const POINT = "/mnt/neo/nas";
const PROXY = "neo-p5-proxy";
const PROXY_SOCKET = "/run/neo-p5/helper.sock";
const PROXY_LOG = "/run/neo-p5/ops.log";
/** One line per `proc.sockets` call: the time, and the helper's CPU in microseconds from the call to its answer. */
const SOCKETS_LOG = "/run/neo-p5/sockets-cpu.log";
const UNITS = ["sleepers", "writer", "shell", "find", "recv", "send"].map(
	(u) => `neo-p5-${u}`,
);
const CLIENT = `${DIR}/processes-client.mjs`;
const FEATURES = ["home", "activity", "settings", "settings.storage"];
const MINUTE = 60_000;
const MIB = 1024 * 1024;
/**
 * Guards what an idle host costs the helper over its 30 looks: at most 12 times the CPU of a fixed piece of work (30 plain
 * reads of every process) measured in the same run, so that the speed of the runner is in both. Nine CI runs showed 6.8
 * (3161 of 462 ms) to 12.0 (2628 of 219 ms). The high ones are fast runners, where the helper took 1.9 to 2.6 s: for them
 * there is a floor of 3.3 s. Twice the usual work is over the budget on both kinds.
 */
const HELPER_CPU_BUDGET_REFERENCES = 12;
const HELPER_CPU_BUDGET_FLOOR_MS = 3300;
const REFERENCE_SCRIPT = `const fs=require("fs");const from=process.cpuUsage();for(let n=0;n<30;n++)for(const pid of fs.readdirSync("/proc")){if(!(pid>0))continue;for(const file of ["stat","status","io"])try{fs.readFileSync("/proc/"+pid+"/"+file)}catch{}}const used=process.cpuUsage(from);console.log((used.user+used.system)/1000)`;

/**
 * Between neod and the helper, to see which operations are asked: passes every byte on and writes one line per call,
 * the time and the operation's name. Nothing of the arguments or answers. Around `proc.sockets` it also reads the
 * helper's CPU counter.
 */
const PROXY_SCRIPT = `const net = require("net"), fs = require("fs");
const [, , listen, to, log, cpuStat, socketsLog] = process.argv;
const cpu = () => Number(/usage_usec ([0-9]+)/.exec(fs.readFileSync(cpuStat, "utf8"))[1]);
net.createServer((client) => {
	const helper = net.connect(to);
	let head = "", named = false;
	client.on("data", (chunk) => {
		if (named) return;
		head += chunk;
		if (!head.includes("\\n")) return;
		named = true;
		const op = /"op":"([a-zA-Z.-]+)"/.exec(head);
		fs.appendFileSync(log, Date.now() + " " + (op ? op[1] : "?") + "\\n");
		if (op && op[1] === "proc.sockets") {
			const at = Date.now(), before = cpu();
			helper.once("data", () => fs.appendFileSync(socketsLog, at + " " + (cpu() - before) + "\\n"));
		}
		head = "";
	});
	client.pipe(helper);
	helper.pipe(client);
	client.on("error", () => helper.destroy());
	helper.on("error", () => client.destroy());
}).listen(listen, () => fs.chmodSync(listen, 0o660));
`;

const skipNfs = skipRealHost ? "not a real-host run" : nfsSkipReason();
if (skipNfs && !skipRealHost)
	console.warn(`process-history: all cases skipped: ${skipNfs}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (name: string, data: unknown) =>
	console.log(`P5 ${name} ${JSON.stringify(data)}`);
/** The clock of the target, which keys the minutes. */
const now = () => Number(sh("date +%s%3N").trim());
const until = async (time: number) => {
	await sleep(Math.max(0, time - now()));
};
/** Waits for the next full minute to begin and says which. */
async function nextMinute(): Promise<number> {
	const start = Math.ceil((now() + 1000) / MINUTE) * MINUTE;
	await until(start);
	return start;
}
/** The minute before `end` is written with the first look after it: at most 10 s later. */
const written = (end: number) => until(end + 15_000);

function query<T>(sql: string): T[] {
	return JSON.parse(
		ok([
			NODE,
			"-e",
			"const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/var/lib/neo/neo.db',{readOnly:true});console.log(JSON.stringify(db.prepare(process.argv[1]).all()))",
			sql,
		]),
	) as T[];
}

interface ShareMinute {
	minute: number;
	read_bytes: number;
	write_bytes: number;
	data_ops: number;
	list_ops: number;
	check_ops: number;
	neod_checks: number;
	named: string;
}
interface ProcessMinute {
	minute: number;
	app_kind: string;
	app: string;
	program: string;
	processes: number;
	read_bytes: number;
	write_bytes: number;
	net_rx_bytes: number;
	net_tx_bytes: number;
	nas: string | null;
}
const between = (from: number, to: number) =>
	`minute >= ${from} and minute < ${to}`;
const shareMinutes = (from: number, to: number) =>
	query<ShareMinute>(
		`select * from share_minute where share = 'nas' and ${between(from, to)} order by minute`,
	);
const processMinutes = (from: number, to: number) =>
	query<ProcessMinute>(
		`select * from process_minute where ${between(from, to)} order by minute`,
	);
const nasOf = (row: ProcessMinute) =>
	row.nas === null
		? []
		: (JSON.parse(row.nas) as {
				share: string;
				certainty: string;
				files: { path: string }[];
			}[]);

/** The counters of the share's mount. */
function shareStats(): MountstatsEntry {
	const entry = parseMountstats(ok(["cat", "/proc/self/mountstats"])).find(
		(e) => e.mountPoint === POINT,
	);
	if (!entry) throw new Error(`no NFS counters for ${POINT}`);
	return entry;
}

const controlGroup = (unit: string) =>
	ok(["systemctl", "show", "-p", "ControlGroup", "--value", unit]).trim();

/** The processes a unit has now. */
const processesIn = (unit: string) =>
	ok(["cat", `/sys/fs/cgroup${controlGroup(unit)}/cgroup.procs`])
		.trim()
		.split("\n").length;

function helperCpu(): { pid: string; usec: number } {
	const group = controlGroup("neo-helper.service");
	const pid = ok([
		"systemctl",
		"show",
		"-p",
		"MainPID",
		"--value",
		"neo-helper.service",
	]).trim();
	const stat = ok(["cat", `/sys/fs/cgroup${group}/cpu.stat`]);
	return { pid, usec: Number(/^usage_usec (\d+)/m.exec(stat)?.[1]) };
}

/** The operations neod asked the helper for from `from` to `to`, by name. */
function helperCalls(from: number, to: number): Record<string, number> {
	const calls: Record<string, number> = {};
	for (const line of ok(["cat", PROXY_LOG]).split("\n")) {
		const [at, op] = line.split(" ");
		if (!op || Number(at) < from || Number(at) >= to) continue;
		calls[op] = (calls[op] ?? 0) + 1;
	}
	return calls;
}

/** The helper's CPU of each `proc.sockets` call from `from` to `to`, in milliseconds. */
function socketsCpuMs(from: number, to: number): number[] {
	return sh(`cat ${SOCKETS_LOG} 2>/dev/null || true`)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ").map(Number) as [number, number])
		.filter(([at]) => at >= from && at < to)
		.map(([, usec]) => usec / 1000);
}

function onTarget(path: string, content: string): void {
	execFileSync("docker", ["exec", "-i", container, "tee", path], {
		input: content,
		stdio: ["pipe", "ignore", "pipe"],
	});
}

/** A program as a transient unit, so that it shows up as its own app. */
function start(unit: string, ...command: string[]): void {
	// the shell's `$(…)` is for the shell, not for systemd
	ok([
		"systemd-run",
		`--unit=${unit}`,
		"--collect",
		"--expand-environment=no",
		...command,
	]);
}
const stop = (unit: string) => run(["systemctl", "stop", `${unit}.service`]);

function seed(script: string): void {
	const r = onServer(["bash", "-c", `set -e; E=${NFS_EXPORT}; ${script}`]);
	if (r.status !== 0) throw new Error(`seeding failed: ${r.stderr}`);
}

describe.skipIf(skipRealHost || skipNfs !== null)(
	"the history of the process overview",
	{ timeout: 12 * MINUTE },
	() => {
		let host: NeoHost;

		beforeAll(async () => {
			run(["bash", "-c", `umount -l ${POINT} 2>/dev/null; true`]);
			const server = startNfsServer().address;
			seed("rm -rf $E/p5-*");
			sh("mount --make-rshared /");
			host = await installNeo(remote, FEATURES);
			host.api.do(
				"storage.mounts.add",
				{
					spec: {
						name: "nas",
						server,
						export: NFS_EXPORT,
						version: "3",
						readOnly: false,
					},
					purposes: ["backups"],
				},
				180,
			);
			ok(["mkdir", "-p", DIR]);
			ok(["chmod", "0755", DIR]);
			onTarget(`${DIR}/proxy.cjs`, PROXY_SCRIPT);
			ok(["chmod", "0644", `${DIR}/proxy.cjs`]);
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", "processes-client.mjs"),
				`${container}:${CLIENT}`,
			]);
			copyTrpcWs(DIR);
			start(
				PROXY,
				"--property=User=neo",
				"--property=Group=neo",
				"--property=RuntimeDirectory=neo-p5",
				NODE,
				`${DIR}/proxy.cjs`,
				PROXY_SOCKET,
				"/run/neo-helper/helper.sock",
				PROXY_LOG,
				`/sys/fs/cgroup${controlGroup("neo-helper.service")}/cpu.stat`,
				SOCKETS_LOG,
			);
			setEnv("NEO_HELPER_SOCKET", PROXY_SOCKET);
			sh("systemctl restart neo.service");
			await host.api.waitHealthy();
			// what neod does once after a start (first looks, catalog, checks) is over before anything is counted
			await sleep(2 * MINUTE);
		}, 40 * MINUTE);

		afterAll(() => {
			thawNfsServer();
			if (process.env.NEO_TEST_KEEP === "1") return;
			for (const unit of [...UNITS, PROXY]) stop(unit);
			if (host) removeNeoHost(host);
			sh(
				"systemctl disable --now mnt-neo-nas.automount mnt-neo-nas.mount 2>/dev/null || true; umount -l /mnt/neo/nas 2>/dev/null || true; rm -f /etc/systemd/system/mnt-neo-nas.mount /etc/systemd/system/mnt-neo-nas.automount; rmdir /mnt/neo/nas 2>/dev/null || true; systemctl daemon-reload; true",
			);
			ok(["rm", "-rf", DIR]);
			seed("rm -rf $E/p5-*");
		}, 10 * MINUTE);

		it("idle for five minutes with 300 more processes: the helper's CPU is in the budget, no look at files, the NAS sees only neod's check, five minutes are recorded", async () => {
			start(
				"neo-p5-sleepers",
				"bash",
				"-c",
				"for i in $(seq 300); do sleep 3600 & done; wait",
			);
			// the measurement says nothing unless they are there: bash and its 300
			await expect
				.poll(() => processesIn("neo-p5-sleepers.service"), {
					timeout: 30_000,
				})
				.toBeGreaterThan(300);
			const from = await nextMinute();
			const to = from + 5 * MINUTE;
			const cpu = helperCpu();
			const stats = shareStats();
			await until(to);
			const cpuAfter = helperCpu();
			const raised = opsRaised(stats, shareStats());
			await written(to);
			// with the sleepers still there, so that it walks as many processes as the looks did
			const referenceCpuMs = Number(ok([NODE, "-e", REFERENCE_SCRIPT]));
			stop("neo-p5-sleepers");

			const calls = helperCalls(from, to);
			const recorded = query<{ minute: number; seconds: number }>(
				`select * from process_recorded where ${between(from, to)} order by minute`,
			);
			const used = cpuAfter.usec - cpu.usec;
			const budget =
				1000 *
				Math.max(
					HELPER_CPU_BUDGET_REFERENCES * referenceCpuMs,
					HELPER_CPU_BUDGET_FLOOR_MS,
				);
			log("idle", {
				helperCpuMs: used / 1000,
				budgetMs: budget / 1000,
				referenceCpuMs,
				calls,
				shareOps: raised,
				recorded: recorded.map((r) => r.seconds),
				shares: shareMinutes(from, to),
				users: processMinutes(from, to).length,
			});
			// the same process throughout: its counter did not start again
			expect(cpuAfter.pid).toBe(cpu.pid);
			expect(used).toBeLessThanOrEqual(budget);
			expect(calls["proc.sample"]).toBeGreaterThanOrEqual(28);
			expect(calls["proc.files"] ?? 0).toBe(0);
			// the kernel's NFS connection is asked about once; nothing else of an idle host moves 64 KiB
			expect(calls["proc.sockets"] ?? 0).toBeLessThanOrEqual(5);
			expect(Object.keys(raised).filter((op) => op !== "FSSTAT")).toEqual([]);
			expect(recorded.map((r) => r.minute)).toEqual(
				[0, 1, 2, 3, 4].map((i) => from + i * MINUTE),
			);
			for (const r of recorded) expect(r.seconds).toBeGreaterThanOrEqual(45);
			for (const share of shareMinutes(from, to))
				expect([share.named, share.read_bytes, share.write_bytes]).toEqual([
					"nobody",
					0,
					0,
				]);
		});

		it("a program that writes to the share for two minutes is recorded as the likely cause, with its file", async () => {
			const from = await nextMinute();
			// 1 MiB a second from the first byte on, never back: what the position moved is what was written
			start(
				"neo-p5-writer",
				NODE,
				"-e",
				`const fs=require("fs");const fd=fs.openSync("${POINT}/p5-write","w");const b=Buffer.alloc(${MIB},7);let at=0;setInterval(()=>{fs.writeSync(fd,b,0,b.length,at);at+=b.length},1000)`,
			);
			await until(from + 2 * MINUTE);
			stop("neo-p5-writer");
			// the last of it is written back up to 35 s later
			const to = from + 3 * MINUTE;
			await written(to);

			const shares = shareMinutes(from, to);
			const rows = processMinutes(from, to).filter(
				(r) => r.app === "neo-p5-writer",
			);
			const kernel = processMinutes(from, to).filter(
				(r) => r.program === "NFS client (kernel)",
			);
			log("writer", { shares, rows, kernel });
			// what was written went out over the kernel's own connection, which no process holds
			expect(
				kernel.reduce((sum, r) => sum + r.net_tx_bytes, 0),
			).toBeGreaterThan(30 * MIB);
			expect(
				shares.some((s) => s.write_bytes > 0 && s.named === "likely"),
			).toBe(true);
			const named = rows.flatMap(nasOf).filter((n) => n.certainty === "likely");
			expect(named.length).toBeGreaterThan(0);
			expect(named[0]).toMatchObject({
				share: "nas",
				files: [{ path: "/p5-write" }],
			});
		});

		it("a shell that only stands on the share while its short children read from it is never the likely cause", async () => {
			seed("head -c 33554432 /dev/urandom > $E/p5-big");
			// the writer's last write-back is out of the next minute's 35 s
			await sleep(40_000);
			const from = await nextMinute();
			start(
				"neo-p5-shell",
				"bash",
				"-c",
				`cd ${POINT} && while true; do dd if=p5-big of=/dev/null bs=1M count=4 iflag=direct status=none; sleep 0.2; done`,
			);
			const to = from + 2 * MINUTE;
			await until(to);
			stop("neo-p5-shell");
			await written(to);

			const shares = shareMinutes(from, to);
			const rows = processMinutes(from, to).filter((r) => nasOf(r).length > 0);
			log("shell", { shares, rows });
			expect(shares.filter((s) => s.read_bytes > 0).length).toBeGreaterThan(0);
			expect(shares.map((s) => s.named)).not.toContain("likely");
			// it was seen standing there: without this, "never the likely cause" would also hold for a shell nobody saw
			expect(
				rows
					.filter((r) => r.app === "neo-p5-shell")
					.flatMap(nasOf)
					.map((n) => n.share),
			).toContain("nas");
			expect(
				rows.flatMap(nasOf).filter((n) => n.certainty === "likely"),
			).toEqual([]);
		});

		it("listing folders over and over shows as listings, and nobody is named", async () => {
			seed(
				"for d in $(seq 1 100); do mkdir -p $E/p5-tree/$d; for f in $(seq 1 30); do : > $E/p5-tree/$d/$f; done; done",
			);
			await sleep(40_000);
			const from = await nextMinute();
			// without the dropped caches the client would answer from memory
			start(
				"neo-p5-find",
				"bash",
				"-c",
				`while true; do find ${POINT}/p5-tree -type f >/dev/null; echo 2 > /proc/sys/vm/drop_caches; sleep 1; done`,
			);
			const to = from + MINUTE;
			await until(to);
			stop("neo-p5-find");
			await written(to);

			const shares = shareMinutes(from, to);
			log("find", { shares, rows: processMinutes(from, to) });
			expect(shares).toHaveLength(1);
			expect(shares[0]?.list_ops).toBeGreaterThan(0);
			expect(shares[0]?.read_bytes).toBe(0);
			expect(shares[0]?.named).toBe("nobody");
		});

		it("two programs that talk over TCP are each named with their traffic, live and in the history", async () => {
			const port = 45_991;
			const listed = () =>
				run(["bash", "-c", `ss -Hltn sport = :${port} | grep -q .`]).status;
			start(
				"neo-p5-recv",
				NODE,
				"-e",
				`require("net").createServer((s)=>s.resume()).listen(${port},"127.0.0.1")`,
			);
			await expect.poll(listed, { timeout: 30_000 }).toBe(0);
			const from = await nextMinute();
			// 1 MiB a second over one connection that stays open
			start(
				"neo-p5-send",
				NODE,
				"-e",
				`const s=require("net").connect(${port},"127.0.0.1");const b=Buffer.alloc(${MIB},7);setInterval(()=>s.write(b),1000)`,
			);
			const watched = run(
				[
					NODE,
					CLIENT,
					JSON.stringify({
						origin: ORIGIN,
						cookie: host.api.cookie,
						durationMs: 25_000,
					}),
				],
				undefined,
				90_000,
			);
			expect(watched.status, watched.err).toBe(0);
			// what one run of `ss` costs on this host, twenty of them
			const cost = sh(
				"TIMEFORMAT='%R %U %S'; { time for i in $(seq 20); do ss -tinHOe >/dev/null; done; } 2>&1; ss -tinHOe | wc -l",
			).trim();
			const to = from + MINUTE;
			await until(to);
			stop("neo-p5-send");
			stop("neo-p5-recv");
			await written(to);

			interface Seen {
				app: string;
				net: { rxBps: number; txBps: number; basis: string };
			}
			const events = watched.out
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Seen[]);
			const most = (app: string, of: "rxBps" | "txBps") =>
				Math.max(
					0,
					...events
						.flat()
						.filter((r) => r.app === app && r.net.basis === "tcp")
						.map((r) => r.net[of]),
				);
			const rows = processMinutes(from, to);
			const bytes = (app: string, of: "net_rx_bytes" | "net_tx_bytes") =>
				rows.filter((r) => r.app === app).reduce((sum, r) => sum + r[of], 0);
			const calls = helperCalls(from, to);
			log("tcp", {
				ssSecondsFor20AndSockets: cost,
				socketsHelperCpuMs: socketsCpuMs(from, to),
				calls,
				events: events.length,
				live: {
					sendTx: most("neo-p5-send", "txBps"),
					recvRx: most("neo-p5-recv", "rxBps"),
				},
				rows: rows.filter((r) => r.app.startsWith("neo-p5-")),
			});
			expect(most("neo-p5-send", "txBps")).toBeGreaterThan(256 * 1024);
			expect(most("neo-p5-recv", "rxBps")).toBeGreaterThan(256 * 1024);
			expect(most("neo-p5-send", "rxBps")).toBeLessThan(64 * 1024);
			// about a minute at 1 MiB a second, counted once on each side
			for (const [app, of] of [
				["neo-p5-send", "net_tx_bytes"],
				["neo-p5-recv", "net_rx_bytes"],
			] as const) {
				expect(bytes(app, of)).toBeGreaterThan(20 * MIB);
				expect(bytes(app, of)).toBeLessThan(75 * MIB);
			}
			// a socket is asked about once, not at every look
			expect(calls["proc.sockets"] ?? 0).toBeLessThanOrEqual(8);
		});

		it("what the rows of this run take", () => {
			const [sizes] = query<Record<string, number>>(
				"select (select count(*) from process_recorded) as minutes, (select count(*) from share_minute) as shares, (select count(*) from process_minute) as users, (select avg(length(coalesce(command,'')) + length(coalesce(nas,'')) + length(app) + length(program)) from process_minute) as text_bytes_per_user",
			);
			log("sizes", sizes);
			expect(sizes?.users).toBeLessThanOrEqual(15 * (sizes?.minutes ?? 0));
			// no mount source and no path of the host's mounts got into the tables
			const all = JSON.stringify(
				query("select program, app, nas from process_minute"),
			);
			expect(all).not.toContain(NFS_EXPORT);
			expect(all).not.toContain(POINT);
		});
	},
);

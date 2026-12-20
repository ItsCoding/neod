import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { ProcTopResult } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runHelperProcContract } from "../../packages/host/src/contract/helper.contract.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import {
	cleanupInnerDocker,
	ensureDockerHost,
	innerDocker,
} from "./docker-host.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// `proc.top` of neo-helper on the dev target (lane PR of wave 2, container neo-dev-w4): the real helper, installed by the
// real installer, answers the real /proc of the container. The client is createRealHelper; only the `connect` seam is
// different (a `docker exec` relays to the socket as the given user), like tests/integration-real/helper.test.ts.
//
// What this proves that the unit tests cannot: the helper, with `ProtectProc=invisible` like every other unit and no
// CAP_SYS_PTRACE for the holder scan of mount.stop (proc.top never uses it), sees processes of OTHER users (hidepid
// exempts gid 0, the helper's group), the redaction
// holds for a real /proc/<pid>/cmdline, hostile command lines come back clean, a Docker container's cgroup is mapped, and
// the helper's sandbox score stays under 4.0.

const remote = `/var/tmp/neo-proc-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
const MARK = "ct-proc-";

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
const helperAs = (user: string, timeoutMs = 30_000): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });

/** Starts a niced busy loop (so it ranks by CPU, and leaves the shared VM to the other lanes) with `extra` as its arguments. */
function plant(user: string | undefined, label: string, ...extra: string[]) {
	const args = [
		"exec",
		"-d",
		...(user ? ["-u", user] : []),
		container,
		"timeout",
		"300",
		"nice",
		"-n",
		"19",
		"bash",
		"-c",
		"while :; do :; done",
		`${MARK}${label}`,
		...extra,
	];
	const r = spawnSync("docker", args, { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`could not start ${label}: ${r.stderr}`);
}

const top = async (
	user = "neo",
	sort: "cpu" | "mem" = "cpu",
): Promise<ProcTopResult> =>
	helperAs(user).call("proc.top", { sort, limit: 100 });

const rowOf = (out: ProcTopResult, label: string) =>
	out.processes.find((p) => p.command.includes(`${MARK}${label}`));

const SECRET_ARGS = [
	"--password=hunter2-ct",
	"--token",
	"sekret-token-ct",
	"https://user:pw-ct@h.example/x",
	"DB_PASSWORD=db-pw-ct",
];

describe.skipIf(skipRealHost)("proc.top on the dev target", () => {
	let work = "";

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-proc-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		const result = install(remote);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
		// A root process with secrets on its command line, one that belongs to the neo user (another uid: what `ProtectProc`
		// decides), and one whose command line is hostile (newline, escape sequence, 5000 characters).
		plant(undefined, "secret", ...SECRET_ARGS);
		plant("neo", "neo");
		plant(
			undefined,
			"hostile",
			"line1\nline2\u001b[2J\u001b]0;pwned\u0007",
			"x".repeat(5000),
		);
		// let the loops reach the CPU before the first sample
		execFileSync("sleep", ["2"]);
	}, 15 * 60_000);

	afterAll(() => {
		run(["pkill", "-f", MARK]);
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	it("the unit keeps ProtectProc=invisible, holds CAP_SYS_PTRACE for the busy-share scan of mount.stop, and has no CAP_KILL", () => {
		expect(
			run([
				"systemctl",
				"show",
				"-p",
				"ProtectProc",
				"neo-helper.service",
			]).out.trim(),
		).toBe("ProtectProc=invisible");
		const bounding = run([
			"systemctl",
			"show",
			"-p",
			"CapabilityBoundingSet",
			"neo-helper.service",
		]).out;
		// CAP_SYS_PTRACE is there on purpose (owner-approved): mount.stop names the processes that hold a busy share by
		// reading their cwd/root/fd links (mounts.ts findHolders). proc.top does not use it; its file-name unit test is the barrier.
		expect(bounding).toContain("cap_sys_ptrace");
		expect(bounding).not.toContain("cap_kill");
	});

	it("sees processes of other users: the neo user's, root's, and pid 1", async () => {
		const out = await top();
		const neo = rowOf(out, "neo");
		expect(neo, JSON.stringify(out.processes.slice(0, 5))).toBeDefined();
		expect(neo?.user).toBe("neo");
		expect(rowOf(out, "secret")?.user).toBe("root");
		const all = await helperAs("neo").call("proc.top", {
			sort: "mem",
			limit: 100,
		});
		expect(all.totalProcesses).toBeGreaterThan(5);
		expect(all.cpuCount).toBeGreaterThan(0);
		expect(all.memTotalBytes).toBeGreaterThan(0);
	}, 60_000);

	it("a busy process shows its CPU share over the window", async () => {
		const out = await top();
		const row = rowOf(out, "secret");
		// a niced loop on an otherwise idle VM: well above idle (the exact figure depends on the other lanes' load)
		expect(row?.cpuPct).toBeGreaterThan(5);
		expect(out.windowMs).toBeGreaterThanOrEqual(300);
		expect(out.windowMs).toBeLessThan(3000);
		expect(out.processes[0]?.cpuPct).toBeGreaterThanOrEqual(row?.cpuPct ?? 0);
	}, 60_000);

	it("hides passwords, tokens and URL credentials on a real command line", async () => {
		const row = rowOf(await top(), "secret");
		expect(row).toBeDefined();
		const text = row?.command ?? "";
		expect(text).toContain("--password=[redacted]");
		expect(text).toContain("--token [redacted]");
		expect(text).toContain("https://[redacted]@h.example/x");
		expect(text).toContain("DB_PASSWORD=[redacted]");
		for (const secret of ["hunter2-ct", "sekret-token-ct", "pw-ct", "db-pw-ct"])
			expect(text).not.toContain(secret);
	}, 60_000);

	it("a hostile command line comes back as one clean line of at most 200 characters", async () => {
		const row = rowOf(await top(), "hostile");
		expect(row).toBeDefined();
		const text = `${row?.name}${row?.command}${row?.user}`;
		expect(row?.command.length).toBe(200);
		expect(row?.command.endsWith("…")).toBe(true);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
		expect(/[\u0000-\u001f\u007f]/.test(text)).toBe(false);
		expect(row?.command).toContain("line1");
		expect(row?.command).not.toContain("pwned\u0007");
	}, 60_000);

	it("kernel threads and processes without a command line show their name in brackets", async () => {
		const all = await top("neo", "mem");
		const bracket = all.processes.filter((p) => /^\[.+\]$/.test(p.command));
		// a container has few kernel threads; when there are some, they are shown like ps does
		for (const p of bracket) expect(p.command).toBe(`[${p.name}]`);
	}, 60_000);

	it("maps a process to its service", async () => {
		const out = await top();
		const row = rowOf(out, "secret");
		// started by `docker exec`: not a unit of the container's systemd, so the host or a docker exec scope; never a made-up one
		expect(["host", "unit", "user", "container", "vm"]).toContain(
			row?.scope.kind,
		);
		const units = (await top("neo", "mem")).processes.filter(
			(p) => p.scope.kind === "unit",
		);
		expect(units.some((p) => /\.service$/.test(p.scope.name))).toBe(true);
	}, 60_000);

	runHelperProcContract("real", () => ({ helper: helperAs("neo") }), 60_000);

	it("only the neo user and root are served; the rest get UNAVAILABLE like for every operation", async () => {
		await expect(
			helperAs("nobody").call("proc.top", { sort: "cpu", limit: 1 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	}, 60_000);

	it("a burst of calls: each is answered or told the helper is busy, and it still answers afterwards", async () => {
		const results = await Promise.allSettled(
			Array.from({ length: 10 }, () =>
				helperAs("neo").call("proc.top", { sort: "cpu", limit: 5 }),
			),
		);
		const answered = results.filter((r) => r.status === "fulfilled");
		expect(answered.length).toBeGreaterThan(0);
		for (const r of results)
			if (r.status === "rejected")
				expect(r.reason).toMatchObject({ code: "UNAVAILABLE" });
		const again = await helperAs("neo").call("proc.top", {
			sort: "mem",
			limit: 3,
		});
		expect(again.processes.length).toBeGreaterThan(0);
	}, 120_000);

	it("one call takes about the sample window, not seconds", async () => {
		const started = Date.now();
		await helperAs("neo").call("proc.top", { sort: "cpu", limit: 100 });
		// includes the docker exec relay (a second or two on the Mac)
		expect(Date.now() - started).toBeLessThan(10_000);
	}, 60_000);

	it("the sandbox still scores below 4.0 in systemd-analyze security", () => {
		const r = run([
			"systemd-analyze",
			"security",
			"neo-helper.service",
			"--no-pager",
		]);
		const match =
			/Overall exposure level for neo-helper\.service:\s+([0-9.]+)/.exec(r.out);
		expect(match, r.out + r.err).not.toBeNull();
		const score = Number(match?.[1]);
		console.log(`systemd-analyze security neo-helper.service: ${score}`);
		expect(score).toBeLessThan(4.0);
	});

	describe("a Docker container", () => {
		const NAME = "neo-t-proc-sleeper";

		beforeAll(() => {
			ensureDockerHost();
			innerDocker(["rm", "-f", NAME]);
			innerDocker([
				"run",
				"-d",
				"--name",
				NAME,
				"--label",
				"neo.test=1",
				"busybox:1.37",
				"nice",
				"-n",
				"19",
				"sh",
				"-c",
				"while :; do :; done",
			]);
			execFileSync("sleep", ["2"]);
		}, 15 * 60_000);

		afterAll(() => {
			innerDocker(["rm", "-f", NAME]);
			cleanupInnerDocker();
		}, 120_000);

		it("shows the container's 12-character id as the place of its processes", async () => {
			const id = innerDocker(["inspect", "--format", "{{.Id}}", NAME]).trim();
			expect(id).toMatch(/^[0-9a-f]{64}$/);
			const out = await top();
			const row = out.processes.find(
				(p) => p.scope.kind === "container" && p.scope.name === id.slice(0, 12),
			);
			expect(
				row,
				JSON.stringify(out.processes.map((p) => p.scope)),
			).toBeDefined();
			expect(row?.command).toContain("while");
			expect(sh(`cat /proc/${row?.pid}/cgroup`)).toContain(id);
		}, 120_000);
	});
});

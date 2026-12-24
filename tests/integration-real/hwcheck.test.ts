import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildResult,
	parseSmartText,
} from "../../apps/server/src/hwcheck/parse.js";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeGateway,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// The hardware check on the dev target: the fixed unit neo-hwcheck, its script and the four helper operations, through the real helper
// socket as the service account `neo` (what neod does). Sizes are tiny (a test file of 8 MiB, 32 MiB written, 48 MiB of memory, a few
// seconds of load) through /etc/neo/hwcheck-test.env, which the script honours only because its first line says so; the file is
// removed at the end (verify.sh flags it). The four tools are installed by the first start with `install: true`, as the owner
// agrees in the real panel. The full disk test is NOT run here: it would fill the disk of the Docker VM; the script tests cover it
// with fake tools.
//
// Memory note: memtester shares the memory of the Mac's Docker VM, so the test asks for 48 MiB only.

const remote = `/var/tmp/neo-hwcheck-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const STATE = "/var/lib/neo-hwcheck";
const CONF = "/etc/neo/hwcheck-test.env";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
const FLAGS = [
	"--no-docker",
	"--no-tailscale",
	"--skip-gateway",
	"--no-nas",
	"--no-cloudflared",
	"--no-netflows",
];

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
const helperAs = (user: string, timeoutMs = 60_000): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });

const RUN_A = "00000000000000a1";
const RUN_B = "00000000000000b2";
const RUN_C = "00000000000000c3";

const TEST_CONF = [
	"neo-hwcheck-test-only",
	"FILE_MIB=8",
	"QUICK_MIB=32",
	"QUICK_RESERVE_MIB=256",
	"DISK_MIN_MIB=8",
	"FLOOR_MIN_MIB=128",
	"MEM_MIN_MIB=16",
	"MEM_MAX_MIB=48",
	"CPU_SINGLE_S=2",
	"CPU_MULTI_S=4",
	"FIO_S=2",
	"",
].join("\n");

type Status = {
	state: string;
	run: string | null;
	part: string | null;
	percent: number;
	message: string;
	missing: string[];
	report: string | null;
};

describe.skipIf(skipRealHost)("hardware check on the dev target", () => {
	let work = "";
	const helper = () => helperAs("neo");

	// A poll that lasts minutes goes through `docker exec` each time; one that fails to open its relay is tried again (twice).
	const status = async (): Promise<Status> => {
		for (let attempt = 0; ; attempt++) {
			try {
				return (await helper().call("hwcheck.status", {})) as Status;
			} catch (error) {
				if (attempt >= 2) throw error;
				await new Promise((r) => setTimeout(r, 1000));
			}
		}
	};

	async function waitEnded(runId: string, ms = 5 * 60_000): Promise<Status> {
		const end = Date.now() + ms;
		for (;;) {
			const s = await status();
			if (s.run === runId && s.state !== "running" && s.state !== "idle")
				return s;
			if (Date.now() > end)
				throw new Error(`the check did not end: ${JSON.stringify(s)}`);
			await new Promise((r) => setTimeout(r, 1000));
		}
	}

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-hwcheck-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		// a panel installed without these parts fails verify.sh over a gateway that an earlier file of the shard left
		removeNeo();
		removeGateway();
		const result = install(remote, ...FLAGS);
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
		// a host that has not run a check: no tool of it, no status of an earlier run (a second run of this file starts clean too)
		sh(
			"systemctl stop neo-hwcheck.service; DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq memtester fio sysbench smartmontools >/dev/null 2>&1; true",
		);
		sh(
			`rm -rf ${STATE}/status ${STATE}/report ${STATE}/request ${STATE}/files`,
		);
		sh("mkdir -p /etc/neo");
		sh(
			`printf '%s' '${TEST_CONF}' > ${CONF} && chown root:root ${CONF} && chmod 0644 ${CONF}`,
		);
	}, 20 * 60_000);

	afterAll(() => {
		run(["systemctl", "stop", "neo-hwcheck.service"]);
		run(["rm", "-f", CONF]);
		run(["rm", "-rf", remote]);
		// this panel has parts switched off and netflows opted out in neo.env: a later file must not upgrade it
		removeNeo();
		rmSync(work, { recursive: true, force: true });
	}, 120_000);

	it("the unit, the script and the folder are installed root-owned, and the test file is the only override", () => {
		expect(sh("stat -c '%a %U:%G' /usr/share/neo/hwcheck/run.sh").trim()).toBe(
			"755 root:root",
		);
		expect(
			sh("stat -c '%a %U:%G' /etc/systemd/system/neo-hwcheck.service").trim(),
		).toBe("644 root:root");
		expect(sh(`stat -c '%U' ${STATE}`).trim()).toBe("root");
		// the unit is not started by anything on its own
		expect(
			run(["systemctl", "is-enabled", "neo-hwcheck.service"]).out.trim(),
		).not.toBe("enabled");
	});

	it("an idle box says which of the four tools are missing", async () => {
		const s = await status();
		expect(s.state).toBe("idle");
		expect(s.missing.sort()).toEqual([
			"fio",
			"memtester",
			"smartmontools",
			"sysbench",
		]);
	});

	it("nothing is installed without the owner's agreement", async () => {
		await expect(
			helper().call("hwcheck.start", {
				run: RUN_A,
				parts: ["cpu"],
				disk: "quick",
				install: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(run(["bash", "-c", "command -v sysbench"]).status).not.toBe(0);
		expect((await status()).state).toBe("idle");
	});

	it("a request that is not exactly the fixed shape is refused by the helper", async () => {
		await expect(
			helper().call("hwcheck.start", {
				run: RUN_A,
				parts: ["cpu; id"],
				disk: "quick",
				install: false,
			} as never),
		).rejects.toBeDefined();
		await expect(
			helper().call("hwcheck.start", {
				run: "../../etc/passwd",
				parts: ["cpu"],
				disk: "quick",
				install: false,
			} as never),
		).rejects.toBeDefined();
	});

	it(
		"a check with the owner's agreement installs the tools, writes and reads back its files, and leaves nothing",
		async () => {
			await helper().call("hwcheck.start", {
				run: RUN_B,
				parts: ["memory", "disk", "cpu"],
				disk: "quick",
				install: true,
			});
			// only one at a time
			await expect(
				helper().call("hwcheck.start", {
					run: RUN_C,
					parts: ["cpu"],
					disk: "quick",
					install: true,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const ended = await waitEnded(RUN_B);
			expect(ended.state).toBe("done");
			expect(ended.report).toContain("@@ end done");
			const result = buildResult(ended.report ?? "", ["memory", "disk", "cpu"]);
			expect(result.memory?.testedBytes).toBeGreaterThan(0);
			expect(result.memory?.testedBytes).toBeLessThanOrEqual(48 * 1024 * 1024);
			expect(result.memory?.faults).toBe(0);
			expect(result.disk?.readBack).toBe("ok");
			expect(result.disk?.verifiedBytes).toBeGreaterThan(0);
			expect(result.disk?.verifiedBytes).toBe(result.disk?.writtenBytes);
			expect(result.disk?.coversAllFreeSpace).toBe(false);
			expect(result.cpu?.singleScore).toBeGreaterThan(0);
			expect(result.cpu?.multiScore).toBeGreaterThan(0);
			// both sysbench runs ended with exit 0: the processor part has the proof it needs for "good"
			expect(result.cpu?.verdict).toBe("good");
			// the test files are gone, the tools are there now
			expect(sh(`ls -A ${STATE}/files 2>/dev/null | wc -l`).trim()).toBe("0");
			expect((await status()).missing).toEqual([]);
			expect(
				run(["systemctl", "is-active", "neo-hwcheck.service"]).out.trim(),
			).not.toBe("active");
		},
		12 * 60_000,
	);

	it(
		"cancelling stops the unit and removes the test files",
		async () => {
			// bigger than before so that there is time to cancel
			sh(
				`sed -i 's/^QUICK_MIB=.*/QUICK_MIB=512/; s/^FIO_S=.*/FIO_S=20/' ${CONF}`,
			);
			await helper().call("hwcheck.start", {
				run: RUN_C,
				parts: ["disk", "cpu"],
				disk: "quick",
				install: false,
			});
			await new Promise((r) => setTimeout(r, 3000));
			// ONE cancel has to be enough, and it has to take effect within seconds (no second try, no half hour of TimeoutStopSec). The
			// second call is what neod's repeat does while the unit is already stopping: it is harmless (and sends the TERM again).
			await helper().call("hwcheck.cancel", {});
			await helper().call("hwcheck.cancel", {});
			const ended = await waitEnded(RUN_C, 30_000);
			expect(ended.state).toBe("cancelled");
			expect(sh(`ls -A ${STATE}/files 2>/dev/null | wc -l`).trim()).toBe("0");
			expect(
				run(["systemctl", "is-active", "neo-hwcheck.service"]).out.trim(),
			).not.toBe("active");
		},
		5 * 60_000,
	);

	it(
		"a cancel while a package is installed lets apt and dpkg finish, then stops: the package system is not left half done",
		async () => {
			sh(
				"DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq memtester >/dev/null 2>&1; true",
			);
			expect(run(["bash", "-c", "command -v memtester"]).status).not.toBe(0);
			const id = "00000000000000e5";
			await helper().call("hwcheck.start", {
				run: id,
				parts: ["memory"],
				disk: "quick",
				install: true,
			});
			// wait for the installation (the cancel must come while it runs), then cancel
			const end = Date.now() + 90_000;
			for (;;) {
				const s = await status();
				if (s.part === "install" || s.state !== "running") break;
				if (Date.now() > end) throw new Error("the install never started");
				await new Promise((r) => setTimeout(r, 200));
			}
			await helper().call("hwcheck.cancel", {});
			const ended = await waitEnded(id, 5 * 60_000);
			expect(ended.state).toBe("cancelled");
			// the installation ran to its end, dpkg is whole, and the memory test did not start after it
			expect(sh("dpkg --audit | wc -l").trim()).toBe("0");
			expect(run(["bash", "-c", "command -v memtester"]).status).toBe(0);
			expect(ended.report ?? "").not.toContain("@@ section memory");
			expect(sh(`ls -A ${STATE}/files 2>/dev/null | wc -l`).trim()).toBe("0");
		},
		8 * 60_000,
	);

	it("what a power cut left is removed at the next boot, and the report is private", () => {
		// the unit that cleans up at boot is installed and enabled, and the check unit stops with KillMode=mixed and no start timeout
		expect(
			sh(
				"stat -c '%a %U:%G' /etc/systemd/system/neo-hwcheck-boot.service",
			).trim(),
		).toBe("644 root:root");
		expect(
			run(["systemctl", "is-enabled", "neo-hwcheck-boot.service"]).out.trim(),
		).toBe("enabled");
		expect(
			sh("systemctl show -p KillMode --value neo-hwcheck.service").trim(),
		).toBe("mixed");
		// simple, not oneshot: systemd runs ExecStop (which sends the TERM again) for a simple unit only
		expect(
			sh("systemctl show -p Type --value neo-hwcheck.service").trim(),
		).toBe("simple");
		expect(
			sh("systemctl show -p ExecStop --value neo-hwcheck.service"),
		).toContain("run.sh stop");
		expect(
			sh(
				"systemctl show -p TimeoutStartUSec --value neo-hwcheck.service",
			).trim(),
		).toBe("infinity");
		// a check that a power cut cut off: its files stay and its status says "running"
		sh(
			`mkdir -p ${STATE}/files && head -c 1048576 /dev/zero > ${STATE}/files/f0 && printf 'state=running\\nrun=00000000000000f6\\npart=disk\\npercent=40\\nmessage=Writing\\nstarted=100\\nended=0\\n' > ${STATE}/status`,
		);
		// what the boot does
		expect(
			run(["systemctl", "restart", "neo-hwcheck-boot.service"]).status,
		).toBe(0);
		expect(sh(`ls -A ${STATE}/files 2>/dev/null | wc -l`).trim()).toBe("0");
		expect(sh(`cat ${STATE}/status`)).toContain("state=failed");
		// the report of the last check is not readable by other users
		expect(sh(`stat -c '%a' ${STATE}/report`).trim()).toBe("600");
	});

	it(
		"smart.read stands alone, gives readings the parser understands and does not leave a check behind",
		async () => {
			const read = (await helper().call("smart.read", {})) as {
				text: string;
				truncated: boolean;
			};
			expect(read.truncated).toBe(false);
			const drives = parseSmartText(read.text);
			// a container on a virtual disk: whatever smartctl finds, nothing crashes and every verdict is one of the four
			for (const d of drives)
				expect(["good", "warning", "bad", "unknown"]).toContain(d.verdict);
			expect((await status()).state).not.toBe("running");
		},
		3 * 60_000,
	);

	it(
		"the folder of the test files is emptied again at the next start",
		async () => {
			sh(`mkdir -p ${STATE}/files && echo left > ${STATE}/files/old`);
			sh(
				`sed -i 's/^QUICK_MIB=.*/QUICK_MIB=32/; s/^FIO_S=.*/FIO_S=2/' ${CONF}`,
			);
			await helper().call("hwcheck.start", {
				run: "00000000000000d4",
				parts: ["cpu"],
				disk: "quick",
				install: false,
			});
			const ended = await waitEnded("00000000000000d4");
			expect(ended.state).toBe("done");
			expect(sh(`ls -A ${STATE}/files 2>/dev/null | wc -l`).trim()).toBe("0");
		},
		5 * 60_000,
	);
});

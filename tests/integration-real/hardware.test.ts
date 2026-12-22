import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { HardwareFacts, HardwareLive, HardwareSeries } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import { PowerReadResult } from "../../packages/shared/src/hardware.js";
import {
	container,
	copyTrpcWs,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";
import { sleep, waitFor } from "./vm-api.js";

// The Hardware tab on the dev target (lane HW1): the installed neo reads the real /proc and /sys of the container and answers
// activity.hardware.live, .series and .facts; the real neo-helper answers power.read (the container has no RAPL, so the list is
// empty: the op still has to work, and has to open nothing but its pinned files).
//
// What this proves that the unit tests cannot: the sandboxed helper can list /sys/class/powercap and answer under
// ProtectKernelTunables, the neo unit (not root) can read the same proc and sysfs files the driver wants, the WebSocket
// subscription delivers a second reading with rates, and a machine without RAPL gets an explanation, not an error.
// NOT covered here (NUC only, see the as-built note): a real k10temp, amdgpu, cpufreq, cpuidle and RAPL.

const remote = `/var/tmp/neo-hardware-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
const STRACE_OUT = "/var/tmp/neo-hw-strace.txt";
const FEATURES = ["home", "activity"];

const helperAs = (user: string): HelperClient =>
	createRealHelper({
		connect: () => {
			const child = spawn(
				"docker",
				["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
				{ stdio: ["pipe", "pipe", "ignore"] },
			);
			const stream = Duplex.from({
				readable: child.stdout,
				writable: child.stdin,
			});
			stream.on("close", () => child.kill());
			return stream;
		},
		timeoutMs: 30_000,
	});

/**
 * One power.read. The neo service asks every few seconds too and the helper allows one call a second, so a call that meets
 * the service's own is told it is busy: asked again once after a second and a bit (a refusal twice in a row is a real failure).
 */
async function powerRead(helper: HelperClient) {
	try {
		return await helper.call("power.read", {});
	} catch (error) {
		if ((error as { code?: string }).code !== "UNAVAILABLE") throw error;
		await sleep(1300);
		return helper.call("power.read", {});
	}
}

describe.skipIf(skipRealHost)("hardware metrics on the dev target", () => {
	let host: NeoHost;
	const hasRapl = () =>
		run([
			"bash",
			"-c",
			"ls /sys/class/powercap 2>/dev/null | grep -c '^intel-rapl:'",
		]).out.trim() !== "0";
	const containerThreads = () =>
		Number(sh("grep -c '^cpu[0-9]' /proc/stat").trim());

	beforeAll(async () => {
		host = await installNeo(remote, FEATURES);
	}, 20 * 60_000);

	afterAll(() => {
		run(["rm", "-f", STRACE_OUT]);
		if (host) removeNeoHost(host);
	}, 120_000);

	/** The second reading of the live subscription, as the Hardware tab gets it. */
	const live = (): HardwareLive => {
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "hardware-live.mjs"),
			`${container}:/var/tmp/hardware-live.mjs`,
		]);
		copyTrpcWs("/var/tmp");
		const r = run([
			"env",
			`NEO_COOKIE=${host.api.cookie}`,
			NODE,
			"/var/tmp/hardware-live.mjs",
		]);
		run(["rm", "-f", "/var/tmp/hardware-live.mjs", "/var/tmp/trpc-ws.mjs"]);
		expect(r.err).toBe("");
		return JSON.parse(r.out.trim()) as HardwareLive;
	};

	it("hardware.live has every thread of the container's /proc/stat, with usage and rates after the second reading", () => {
		const reading = live();
		const expected = containerThreads();
		expect(expected).toBeGreaterThanOrEqual(1);
		expect(reading.threads).toHaveLength(expected);
		for (const t of reading.threads) {
			expect(t.usagePct).toBeGreaterThanOrEqual(0);
			expect(t.usagePct).toBeLessThanOrEqual(100);
			expect(t.core).toBeLessThanOrEqual(t.id);
		}
		// the container has memory and TCP counters; the rates exist from the second reading on
		expect(
			reading.memory.swapInPps === null || reading.memory.swapInPps >= 0,
		).toBe(true);
		expect(reading.network.openFiles).toBeGreaterThan(0);
	}, 90_000);

	it("without RAPL power is null and the facts explain it; with RAPL there are watts", async () => {
		const facts = host.api.query<HardwareFacts>("activity.hardware.facts");
		expect(facts.threadCount).toBe(containerThreads());
		expect(facts.sources.cpu).toEqual({ ok: true, reason: null });
		if (hasRapl()) {
			expect(facts.sources.power?.ok).toBe(true);
			return;
		}
		expect(facts.sources.power?.ok).toBe(false);
		expect(facts.sources.power?.reason).toMatch(/no power counters/);
		const reading = live();
		expect(reading.power).toEqual({ packageW: null, coreW: null, gpuW: null });
		// the facts never carry a path or an error text
		expect(JSON.stringify(facts)).not.toMatch(/\/sys\/|EACCES|ENOENT/);
	}, 90_000);

	it("power.read through the real helper returns an empty or valid list and never errors; a second call within a second is told it is busy", async () => {
		const helper = helperAs("neo");
		const first = await powerRead(helper);
		expect(PowerReadResult.safeParse(first).success).toBe(true);
		if (!hasRapl()) expect(first.domains).toEqual([]);
		// four calls at once: the helper answers at most one a second, so the others are told it is busy
		await sleep(1300);
		const burst = await Promise.allSettled(
			Array.from({ length: 4 }, () => helper.call("power.read", {})),
		);
		const refused = burst.filter((r) => r.status === "rejected");
		for (const r of refused)
			expect((r as PromiseRejectedResult).reason).toMatchObject({
				code: "UNAVAILABLE",
			});
		expect(refused.length).toBeGreaterThan(0);
		await sleep(1300);
		const later = await powerRead(helper);
		expect(PowerReadResult.safeParse(later).success).toBe(true);
	}, 90_000);

	it("power.read refuses an argument as INVALID and only the neo user and root are served", async () => {
		await expect(
			helperAs("neo").call("power.read", { path: "/etc/shadow" } as never),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			helperAs("nobody").call("power.read", {}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	}, 60_000);

	it("the helper opens nothing under /sys but the powercap directory and the three pinned files", async () => {
		if (run(["bash", "-c", "command -v strace"]).status !== 0) {
			// the dev target is ours: strace may be installed here (nothing on the NUC)
			run(
				["bash", "-c", "apt-get install -y strace >/dev/null 2>&1"],
				undefined,
				300_000,
			);
		}
		if (run(["bash", "-c", "command -v strace"]).status !== 0) {
			console.warn(
				"hardware: strace is not available in the dev target; the pinned names are covered by power.test.ts only",
			);
			return;
		}
		const helper = helperAs("neo");
		await helper.call("helper.ping", {});
		await sleep(1300);
		const pid = sh(
			"systemctl show -p MainPID --value neo-helper.service",
		).trim();
		expect(Number(pid)).toBeGreaterThan(1);
		run(["rm", "-f", STRACE_OUT]);
		// strace runs in the background for a few seconds around one power.read
		run([
			"bash",
			"-c",
			`(timeout 8 strace -f -qq -e trace=openat,open,openat2,getdents64 -o ${STRACE_OUT} -p ${pid} >/dev/null 2>&1 &) ; sleep 1`,
		]);
		await powerRead(helper);
		await sleep(2500);
		const trace = sh(`cat ${STRACE_OUT} || true`);
		const sysPaths = [...trace.matchAll(/"(\/sys\/[^"]*)"/g)].map(
			(m) => m[1] as string,
		);
		for (const path of sysPaths)
			expect(path, trace).toMatch(
				/^\/sys\/(?:class\/powercap\/?|class\/powercap\/intel-rapl:\d+(?::\d+)?\/(?:name|energy_uj|max_energy_range_uj)|devices\/virtual\/powercap\/.*\/(?:name|energy_uj|max_energy_range_uj))$/,
			);
		// and that it did look at the directory (the trace did catch the call)
		expect(
			sysPaths.some((p) => p.startsWith("/sys/class/powercap")),
			trace,
		).toBe(true);
	}, 120_000);

	it("hardware.series answers with points once a minute of rounds has passed", async () => {
		const series = await waitFor(
			"saved hardware series",
			() => {
				const out = host.api.query<HardwareSeries>("activity.hardware.series", {
					names: ["cpu.thread.0.usage", "mem.dirty", "not.stored"],
					range: "15m",
				});
				return out[0] && out[0].points.length > 0 ? out : null;
			},
			180_000,
			5_000,
		);
		expect(series.map((s) => s.name)).toEqual([
			"cpu.thread.0.usage",
			"mem.dirty",
			"not.stored",
		]);
		expect(series[2]?.points).toEqual([]);
		for (const p of series[0]?.points ?? []) {
			expect(p.value).toBeGreaterThanOrEqual(0);
			expect(p.value).toBeLessThanOrEqual(100);
		}
	}, 240_000);

	it("a bad series name is refused by the server", () => {
		expect(() =>
			host.api.query("activity.hardware.series", {
				names: ["A b"],
				range: "1h",
			}),
		).toThrow(/failed/);
	});
});

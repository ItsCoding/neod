import type { ProcessScope, ProcSampleResult } from "@neo/shared";
import { fakeId } from "./docker-seed.js";

// The one scripted scene of the process overview on the mock host, with the people of its approved mock: the same processes
// behind every helper operation that reads them. It runs on the mock's clock and repeats every 90 s:
//   busy (45 s)    immich reads photos; its machine learning reads a little too
//   unnamed (20 s) a share moves and no process on this server did it
//   idle (25 s)    nothing happens

export const SCENARIO_PHASES = [
	{ name: "busy", seconds: 45 },
	{ name: "unnamed", seconds: 20 },
	{ name: "idle", seconds: 25 },
] as const;
export type ScenarioPhase = (typeof SCENARIO_PHASES)[number]["name"];

const CYCLE_S = SCENARIO_PHASES.reduce((sum, p) => sum + p.seconds, 0);
const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** A rate per phase (busy, unnamed, idle), or one rate for all three. */
type Rate = number | readonly [number, number, number];

interface Person {
	pid: number;
	ppid?: number;
	name: string;
	command: string;
	user?: string;
	scope: ProcessScope;
	kernel?: boolean;
	rss: number;
	/** Percent of one core, which is also ticks per second. */
	cpu: Rate;
	read?: Rate;
	write?: Rate;
}

const container = (name: string): ProcessScope => ({
	kind: "container",
	name: fakeId(`container:${name}`).slice(0, 12),
});
const unit = (name: string): ProcessScope => ({ kind: "unit", name });
const HOST: ProcessScope = { kind: "host", name: "host" };

const PEOPLE: Person[] = [
	{
		pid: 1,
		ppid: 0,
		name: "systemd",
		command: "/sbin/init",
		scope: unit("init.scope"),
		rss: 14 * MIB,
		cpu: 0.1,
	},
	{
		pid: 2,
		ppid: 0,
		name: "kthreadd",
		command: "[kthreadd]",
		scope: HOST,
		kernel: true,
		rss: 0,
		cpu: 0,
	},
	{
		pid: 71,
		ppid: 2,
		name: "kworker/u16:2",
		command: "[kworker/u16:2]",
		scope: HOST,
		kernel: true,
		rss: 0,
		cpu: 1.4,
	},
	{
		pid: 388,
		name: "systemd-journal",
		command: "/usr/lib/systemd/systemd-journald",
		scope: unit("systemd-journald.service"),
		rss: 31 * MIB,
		cpu: 0.2,
		write: 12 * KIB,
	},
	{
		pid: 812,
		name: "node",
		command:
			"/opt/neo/node/bin/node /opt/neo/current/app/dist/main.js --port 3000",
		user: "neo",
		scope: unit("neo.service"),
		rss: 212 * MIB,
		cpu: 2.4,
		write: 30 * KIB,
	},
	{
		pid: 905,
		name: "sshd",
		command: "sshd: user@pts/0",
		scope: unit("ssh.service"),
		rss: 9 * MIB,
		cpu: 0.1,
	},
	{
		pid: 1533,
		name: "qemu-system-x86",
		command: "/usr/bin/qemu-system-x86_64 -name guest=web-01",
		user: "libvirt-qemu",
		scope: { kind: "vm", name: "web-01" },
		rss: 4 * GIB,
		cpu: 12.6,
		read: 40 * KIB,
		write: 420 * KIB,
	},
	{
		pid: 2210,
		name: "dockerd",
		command: "/usr/bin/dockerd -H fd://",
		scope: unit("docker.service"),
		rss: 140 * MIB,
		cpu: 1.1,
		write: 8 * KIB,
	},
	{
		pid: 2650,
		name: "jellyfin",
		command: "/jellyfin/jellyfin --ffmpeg /usr/lib/jellyfin-ffmpeg/ffmpeg",
		user: "1000",
		scope: container("jellyfin"),
		rss: 480 * MIB,
		cpu: 1.8,
	},
	{
		pid: 4090,
		name: "redis-server",
		command: "redis-server *:6379",
		user: "999",
		scope: container("immich_redis"),
		rss: 14 * MIB,
		cpu: 0.3,
	},
	{
		pid: 4101,
		name: "caddy",
		command: "/opt/neo/caddy/caddy run --config /run/neo-caddy/caddy.json",
		user: "caddy",
		scope: unit("neo-caddy.service"),
		rss: 60 * MIB,
		cpu: 1.2,
	},
	{
		pid: 4181,
		name: "immich-server",
		command: "node /usr/src/app/server/dist/main.js",
		scope: container("immich_server"),
		rss: 640 * MIB,
		cpu: [38.2, 3, 0.4],
		read: [12 * MIB, 0, 0],
		write: [310 * KIB, 0, 0],
	},
	{
		pid: 4302,
		name: "python3",
		command: "python3 -m immich_ml",
		scope: container("immich_machine_learning"),
		rss: Math.round(1.2 * GIB),
		cpu: [71.5, 0.5, 0.2],
		read: [900 * KIB, 0, 0],
	},
	{
		pid: 4410,
		name: "postgres",
		command: "postgres: checkpointer",
		user: "999",
		scope: container("immich_postgres"),
		rss: 190 * MIB,
		cpu: 4.1,
		read: 80 * KIB,
		write: [1100 * KIB, 200 * KIB, 40 * KIB],
	},
	{
		pid: 4411,
		ppid: 4410,
		name: "postgres",
		command: "postgres: walwriter",
		user: "999",
		scope: container("immich_postgres"),
		rss: 41 * MIB,
		cpu: 0.8,
		write: [420 * KIB, 90 * KIB, 10 * KIB],
	},
	{
		pid: 4412,
		ppid: 4410,
		name: "postgres",
		command: "postgres: immich immich [local] idle",
		user: "999",
		scope: container("immich_postgres"),
		rss: 36 * MIB,
		cpu: 0.2,
	},
	{
		pid: 5120,
		name: "filebrowser",
		command: "filebrowser --config /config/settings.json",
		user: "1000",
		scope: container("filebrowser"),
		rss: 38 * MIB,
		cpu: 0.1,
	},
	{
		pid: 6002,
		name: "tailscaled",
		command: "/usr/sbin/tailscaled --state=/var/lib/tailscale/tailscaled.state",
		scope: unit("tailscaled.service"),
		rss: 55 * MIB,
		cpu: 0.8,
	},
];

const rateOf = (rate: Rate, phase: number): number =>
	typeof rate === "number" ? rate : (rate[phase] as number);

/** What a rate adds up to after `seconds` of the script: a counter that only rises. */
function total(rate: Rate, seconds: number): number {
	let cycle = 0;
	let rest = seconds % CYCLE_S;
	let part = 0;
	for (const [i, phase] of SCENARIO_PHASES.entries()) {
		cycle += rateOf(rate, i) * phase.seconds;
		part += rateOf(rate, i) * Math.min(rest, phase.seconds);
		rest = Math.max(0, rest - phase.seconds);
	}
	return Math.round(Math.floor(seconds / CYCLE_S) * cycle + part);
}

export interface ProcessScenario {
	phase(): ScenarioPhase;
	/** `proc.sample`. */
	sample(describe: number[]): ProcSampleResult;
}

export function createProcessScenario(now: () => number): ProcessScenario {
	const startedAt = now();
	const elapsedMs = () => Math.max(0, now() - startedAt);
	/** Seconds of the script, ten rounds in already: counters are not zero when the mock starts. */
	const seconds = () => 10 * CYCLE_S + elapsedMs() / 1000;
	const startTimeOf = (pid: number) => 100 + pid;
	return {
		phase() {
			let rest = seconds() % CYCLE_S;
			for (const phase of SCENARIO_PHASES) {
				if (rest < phase.seconds) return phase.name;
				rest -= phase.seconds;
			}
			return "idle";
		},
		sample(describe) {
			const at = seconds();
			const asked = new Set(describe);
			return {
				sampledAt: now(),
				monotonicMs: Math.round(elapsedMs()),
				cpuCount: 8,
				memTotalBytes: 32 * GIB,
				totalProcesses: PEOPLE.length,
				truncated: false,
				processes: PEOPLE.map((p) => ({
					pid: p.pid,
					startTime: startTimeOf(p.pid),
					ppid: p.ppid ?? 1,
					name: p.name,
					ticks: total(p.cpu, at),
					rssBytes: p.rss,
					kernel: p.kernel ?? false,
					faults: p.pid * 3,
					childFaults: 0,
					ended: false,
					io: {
						readBytes: total(p.read ?? 0, at),
						writeBytes: total(p.write ?? 0, at),
					},
				})),
				details: PEOPLE.filter((p) => asked.has(p.pid)).map((p) => ({
					pid: p.pid,
					startTime: startTimeOf(p.pid),
					user: p.user ?? "root",
					command: p.command,
					scope: p.scope,
				})),
			};
		},
	};
}

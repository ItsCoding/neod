import {
	type HeldFile,
	PROC_SUBCOMMAND_PROGRAMS,
	type ProcessScope,
	type ProcFilesResult,
	type ProcSampleResult,
	type ProcSocketsResult,
} from "@neo/shared";
import type { TcpSockets } from "../ports.js";
import { fakeId } from "./docker-seed.js";

// The one scripted scene of the process overview on the mock host, with the people of its approved mock: the same processes
// behind every helper operation that reads them. It runs on the mock's clock and repeats every 90 s:
//   busy (30 s)     immich reads photos; its machine learning reads a little too
//   unnamed (20 s)  media moves and no process on this server has a file open there
//   requests (20 s) jellyfin has a folder of media open while media is only listed and checked
//   idle (20 s)     nothing moves

export const SCENARIO_PHASES = [
	{ name: "busy", seconds: 30 },
	{ name: "unnamed", seconds: 20 },
	{ name: "requests", seconds: 20 },
	{ name: "idle", seconds: 20 },
] as const;
export type ScenarioPhase = (typeof SCENARIO_PHASES)[number]["name"];

const CYCLE_S = SCENARIO_PHASES.reduce((sum, p) => sum + p.seconds, 0);
const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** A rate per phase (busy, unnamed, requests, idle), or one rate for all of them. */
type Rate = number | readonly [number, number, number, number];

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

/** What the history keeps of a command line: the program, and its first argument when that is a sub-command or script. */
function briefOf(command: string): string {
	const [program = "", first = ""] = command.split(" ");
	const name = program.slice(program.lastIndexOf("/") + 1);
	const kept =
		/^[\w./+-]+\.(?:py|js|sh)$/.test(first) ||
		(PROC_SUBCOMMAND_PROGRAMS.has(name) && /^[a-z]+(?:-[a-z]+)*$/.test(first));
	return kept ? `${name} ${first}` : name;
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
		cpu: [38.2, 3, 0.4, 0.4],
		read: [12 * MIB, 0, 0, 0],
		write: [310 * KIB, 0, 0, 0],
	},
	{
		pid: 4302,
		name: "python3",
		command: "python3 -m immich_ml",
		scope: container("immich_machine_learning"),
		rss: Math.round(1.2 * GIB),
		cpu: [71.5, 0.5, 0.2, 0.2],
		read: [900 * KIB, 0, 0, 0],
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
		write: [1100 * KIB, 200 * KIB, 40 * KIB, 40 * KIB],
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
		write: [420 * KIB, 90 * KIB, 10 * KIB, 10 * KIB],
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
		// no container of the mock Docker: as a unit it keeps its name on screen
		scope: unit("filebrowser.service"),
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

const NAS_ADDRESS = "192.168.1.10";
const NAS = `${NAS_ADDRESS}:/volume1`;

/** The TCP sockets the programs of the scene have in the host's network, with the bytes a second they move. */
const SOCKETS: { inode: number; pid: number; rx: Rate; tx: Rate }[] = [
	{ inode: 51_201, pid: 812, rx: 6 * KIB, tx: 48 * KIB },
	{
		inode: 51_202,
		pid: 4101,
		rx: [1200 * KIB, 2 * KIB, 2 * KIB, 2 * KIB],
		tx: [1200 * KIB, 3 * KIB, 3 * KIB, 3 * KIB],
	},
	{ inode: 51_203, pid: 905, rx: KIB, tx: 4 * KIB },
	{ inode: 51_204, pid: 6002, rx: 2 * KIB, tx: KIB },
];
/** The scene's NAS shares: the device number of each and, as its source, the folder of the NAS. */
export const SCENARIO_SHARES: ReadonlyMap<
	string,
	{ device: string; source: string }
> = new Map(
	["photos", "media", "backups"].map((name, i) => [
		name,
		{ device: `0:${41 + i}`, source: `${NAS}/${name}` },
	]),
);

interface Open {
	pid: number;
	share: string;
	during: readonly ScenarioPhase[];
	mountPoint: string;
	below: string;
	kind: HeldFile["kind"];
	/** Another folder of the NAS than the share's own: the server cannot tell where in the share the file is. */
	source?: string;
}

const OPEN: Open[] = [
	{
		pid: 2650,
		share: "media",
		during: ["busy", "requests", "idle"],
		mountPoint: "/media",
		below: "/Movies",
		kind: "folder",
	},
	{
		pid: 4181,
		share: "photos",
		during: ["busy"],
		mountPoint: "/photos",
		below: "/2024/IMG_0412.HEIC",
		kind: "file",
	},
	{
		pid: 4302,
		share: "photos",
		during: ["busy"],
		mountPoint: "/photos",
		below: "/2024/IMG_0399.HEIC",
		kind: "file",
	},
	{
		pid: 5120,
		share: "media",
		during: ["busy", "requests", "idle"],
		mountPoint: "/srv",
		below: "/Home Videos/beach-2019.mov",
		kind: "file",
		source: NAS,
	},
];

/**
 * What the server's NFS client counts per share: bytes per second read, and requests per second. Every MiB read is one
 * READ request. photos is what immich and its machine learning read; media moves with nobody here holding it, later it
 * is only listed and checked.
 */
const SHARE_TRAFFIC: Record<
	string,
	{ read?: Rate; list?: Rate; check?: Rate }
> = {
	photos: { read: [12 * MIB + 900 * KIB, 0, 0, 0] },
	media: {
		read: [0, 8 * MIB, 0, 0],
		list: [0, 0, 30, 0],
		check: [0, 0, 240, 0],
	},
	backups: {},
};

/** `/proc/self/mountinfo` and `/proc/self/mountstats` of the scene, `seconds` into the script. */
function nfsTables(seconds: number): {
	mountstats: string;
	mountinfo: string;
	shares: string[];
} {
	const mountinfo: string[] = [];
	const mountstats: string[] = [];
	for (const [i, [name, share]] of [...SCENARIO_SHARES].entries()) {
		const traffic = SHARE_TRAFFIC[name] ?? {};
		const read = total(traffic.read ?? 0, seconds);
		const point = `/mnt/neo/${name}`;
		mountinfo.push(
			`${60 + i} 25 ${share.device} / ${point} rw,relatime - nfs4 ${share.source} rw,vers=4.2,addr=${NAS_ADDRESS}`,
		);
		const ops = {
			GETATTR: 10 + total(traffic.check ?? 0, seconds),
			READ: Math.floor(read / MIB),
			READDIRPLUS: total(traffic.list ?? 0, seconds),
		};
		mountstats.push(
			`device ${share.source} mounted on ${point} with fstype nfs4 statvers=1.1`,
			`\tbytes:\t0 0 0 0 ${read} 0 0 0`,
			"\tper-op statistics",
			...Object.entries(ops).map(([op, n]) => `\t${op}: ${n} ${n} 0`),
		);
	}
	return {
		mountinfo: `${mountinfo.join("\n")}\n`,
		mountstats: `${mountstats.join("\n")}\n`,
		shares: [...SCENARIO_SHARES.keys()],
	};
}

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

/** `ss` on the scene: the programs' sockets, and the kernel's connection to the NAS that carries what the shares read. */
function tcpSockets(seconds: number, nas: readonly string[]): TcpSockets {
	const socket = (inode: number, rx: Rate, tx: Rate, toNas = false) => ({
		inode,
		received: total(rx, seconds),
		sent: total(tx, seconds),
		nas: toNas,
	});
	const read = Object.values(SHARE_TRAFFIC).reduce(
		(sum, t) => sum + total(t.read ?? 0, seconds),
		0,
	);
	return {
		sockets: [
			...SOCKETS.map((s) => socket(s.inode, s.rx, s.tx)),
			{
				...socket(
					51_300,
					0,
					[180 * KIB, 60 * KIB, KIB, KIB],
					nas.includes(NAS_ADDRESS),
				),
				received: read,
			},
		],
		truncated: false,
	};
}

export interface ProcessScenario {
	phase(): ScenarioPhase;
	/** `ss`; `nas`: the addresses of the NFS mounts. */
	tcp(nas: readonly string[]): TcpSockets;
	/** `proc.sample`. */
	sample(describe: number[]): ProcSampleResult;
	/** `proc.sockets`: the kernel's NFS connection is nobody's. */
	sockets(inodes: number[]): ProcSocketsResult;
	/** `proc.files`. */
	files(shares: string[]): ProcFilesResult;
	/** The NFS tables neod reads itself; `shares` are the ones the scene has, whether neod set them up or not. */
	tables(): { mountstats: string; mountinfo: string; shares: string[] };
}

export function createProcessScenario(now: () => number): ProcessScenario {
	const startedAt = now();
	const elapsedMs = () => Math.max(0, now() - startedAt);
	/** Seconds of the script, ten rounds in already: counters are not zero when the mock starts. */
	const seconds = () => 10 * CYCLE_S + elapsedMs() / 1000;
	const startTimeOf = (pid: number) => 100 + pid;
	const phaseNow = (): ScenarioPhase => {
		let rest = seconds() % CYCLE_S;
		for (const phase of SCENARIO_PHASES) {
			if (rest < phase.seconds) return phase.name;
			rest -= phase.seconds;
		}
		return "idle";
	};
	return {
		phase: phaseNow,
		tables: () => nfsTables(seconds()),
		tcp: (nas) => tcpSockets(seconds(), nas),
		sockets: (inodes) => ({
			found: SOCKETS.filter((s) => inodes.includes(s.inode)).map((s) => ({
				inode: s.inode,
				pid: s.pid,
				startTime: startTimeOf(s.pid),
			})),
			truncated: false,
		}),
		files(names) {
			const phase = phaseNow();
			const at = seconds();
			return {
				sampledAt: now(),
				shares: names.map((name) => ({
					name,
					device: SCENARIO_SHARES.get(name)?.device ?? null,
					source: SCENARIO_SHARES.get(name)?.source ?? null,
				})),
				holders: OPEN.filter(
					(o) => o.during.includes(phase) && names.includes(o.share),
				).map((o) => {
					const share = SCENARIO_SHARES.get(o.share);
					const read = PEOPLE.find((p) => p.pid === o.pid)?.read ?? 0;
					const folder = o.kind === "folder";
					return {
						pid: o.pid,
						startTime: startTimeOf(o.pid),
						device: share?.device ?? "",
						files: [
							{
								fd: 12,
								mountPoint: o.mountPoint,
								below: o.below,
								kind: o.kind,
								access: "read" as const,
								append: false,
								// the position moves with what the program reads
								pos: folder ? 0 : total(read, at),
								deleted: false,
								source: o.source ?? share?.source ?? null,
							},
						],
						more: 0,
					};
				}),
				fdsRead: 640,
				truncated: false,
			};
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
					brief: briefOf(p.command),
					scope: p.scope,
				})),
			};
		},
	};
}

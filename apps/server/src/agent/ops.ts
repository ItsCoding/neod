import { readFile, statfs } from "node:fs/promises";
import {
	availableParallelism,
	hostname,
	networkInterfaces,
	release,
	totalmem,
	uptime,
} from "node:os";
import {
	AGENT_HELPER_OPS,
	AGENT_OPS,
	type BoxInfo,
	BoxLoginUser,
	type DiskCounters,
	NeoError,
	type OpsFacts,
} from "@neo/shared";
import {
	type ActivityOpsDeps,
	createActivityHandlers,
} from "./activity-ops.js";
import { createDiskHandlers } from "./disk-ops.js";
import {
	createDockerHandlers,
	type DockerOpsDeps,
	dockerEvents,
} from "./docker-ops.js";
import type { LayerOpsDeps } from "./layer-ops.js";
import { createNetOps, type NetOpsDeps } from "./net-ops.js";
import { createReleaseHandlers, type ReleaseOpsDeps } from "./release-ops.js";
import type { AgentVm } from "./safe-write.js";
import type { AgentContext, AgentEvents, AgentOps } from "./session.js";
import { createStackHandlers, type StackOpsDeps } from "./stack-ops.js";
import { createVmHandlers, vmEvents } from "./vm-ops.js";
import type { VolumeLocks } from "./volume-locks.js";

export { hashMachineId } from "./box-env.js";

// The operations the agent answers (the table is `AGENT_OPS` in @neo/shared). In this milestone: who the box is, a ping, and a
// gate to neo-helper with an allow-list that is empty until an operation needs it.

export interface BoxInfoSources {
	readFile(path: string): Promise<string>;
	hostName(): string;
	kernel(): string;
	uptime(): number;
	threads(): number;
	totalMemory(): number;
	/** Bytes free to the agent's user on the file system of `/`. */
	diskFree(): Promise<number>;
	interfaces(): ReturnType<typeof networkInterfaces>;
	/** Docker here; a box without this source says it has none (the real agent gives `readBoxDocker`). */
	docker?(): Promise<BoxInfo["docker"]>;
}

export const realInfoSources: BoxInfoSources = {
	readFile: (path) => readFile(path, "utf8"),
	hostName: hostname,
	kernel: release,
	uptime,
	threads: availableParallelism,
	totalMemory: totalmem,
	diskFree: async () => {
		const stats = await statfs("/");
		return Number(stats.bavail) * Number(stats.bsize);
	},
	interfaces: networkInterfaces,
};

/** `PRETTY_NAME` of an os-release file, without its quotes. */
export function parseOsRelease(text: string): string | null {
	const line = text.split("\n").find((l) => l.startsWith("PRETTY_NAME="));
	if (!line) return null;
	const value = line
		.slice("PRETTY_NAME=".length)
		.trim()
		.replace(/^"(.*)"$/, "$1");
	return value === "" ? null : value;
}

/** The interface of the default route with the lowest metric, from `/proc/net/route`. */
export function defaultInterface(routes: string): string | null {
	let best: { name: string; metric: number } | null = null;
	for (const line of routes.split("\n").slice(1)) {
		const f = line.trim().split(/\s+/);
		const [name, destination, , , , , metric, mask] = f;
		if (!name || destination !== "00000000" || mask !== "00000000") continue;
		const m = Number.parseInt(metric ?? "", 10);
		if (!best || m < best.metric)
			best = { name, metric: Number.isFinite(m) ? m : 0 };
	}
	return best?.name ?? null;
}

const orNull = async <T>(read: () => Promise<T>): Promise<T | null> => {
	try {
		return await read();
	} catch {
		return null;
	}
};

export async function readBoxInfo(src: BoxInfoSources): Promise<BoxInfo> {
	const [routes, osRelease, diskFree, docker] = await Promise.all([
		orNull(() => src.readFile("/proc/net/route")),
		orNull(() => src.readFile("/etc/os-release")),
		orNull(() => src.diskFree()),
		orNull(async () => (await src.docker?.()) ?? null),
	]);
	const name = routes === null ? null : defaultInterface(routes);
	const entries = (name ? src.interfaces()[name] : undefined) ?? [];
	const v4 = entries.find((e) => e.family === "IPv4" && !e.internal);
	const mac = entries.find((e) => e.mac && e.mac !== "00:00:00:00:00:00")?.mac;
	const kernel = src.kernel();
	return {
		hostName: src.hostName().slice(0, 253) || "unknown",
		os: (osRelease && parseOsRelease(osRelease)) || `Linux ${kernel}`,
		kernel,
		uptimeSeconds: Math.max(0, Math.floor(src.uptime())),
		threads: Math.max(1, src.threads()),
		memoryBytes: Math.max(0, Math.floor(src.totalMemory())),
		diskFreeBytes: Math.max(0, Math.floor(diskFree ?? 0)),
		mac: mac?.toLowerCase() ?? null,
		address: v4?.address ?? null,
		docker,
	};
}

/** What `helper.call` needs of the helper client; main.ts adapts the real one. */
export interface AgentHelper {
	call(
		op: string,
		args: unknown,
		opts: { signal: AbortSignal; onProgress?(progress: unknown): void },
	): Promise<unknown>;
}

export interface AgentDeps {
	info(): Promise<BoxInfo>;
	now(): number;
	helper?: AgentHelper;
	/** The helper operations box 1 may call (default `AGENT_HELPER_OPS`, which is empty for now). */
	helperAllow?: readonly string[];
	/** Where this box keeps releases (see release-ops.ts). Without it the `release.*` operations answer UNAVAILABLE. */
	release?: ReleaseOpsDeps;
	/** `NEO_LOGIN_USER` of this box (the account box 1's terminal key opens); null when it is not known. */
	loginUser?: () => Promise<string | null>;
	/** The box's own VM driver: what the `vm.*` operations ask. Without it they answer UNAVAILABLE. */
	vm?: AgentVm;
	/** Who holds a volume of this box right now (default: `flock` files; tests bring their own). */
	volumeLocks?: VolumeLocks;
	/** The units that hold a machine's backup layer (`vm.layer.*`); without them direct backups are not offered. */
	layers?: LayerOpsDeps;
	/** The clock of the network test streams (tests). */
	net?: NetOpsDeps;
	/** The box's own Docker: what the `docker.*` operations ask. Without it they answer UNAVAILABLE. */
	docker?: DockerOpsDeps["docker"];
	dockerHere?: DockerOpsDeps["dockerHere"];
	/** Whether an apply runs for an app (default: the locks of `stacks`, else none does). */
	stackLocks?: DockerOpsDeps["stackLocks"];
	/** Stacks on this box: their applies run as units here. Without it the `stack.*` and `job.*` operations answer UNAVAILABLE. */
	stacks?: StackOpsDeps;
	/** `docker exec -it` under a pseudo-terminal, for `docker.shell`. */
	containerShell?: DockerOpsDeps["shell"];
	sweepLogins?: DockerOpsDeps["sweepLogins"];
	/** The drivers behind `activity.read`; without them the live values are not available here. */
	activity?: ActivityOpsDeps;
	/** The counters of this box's drives and cgroups (`disk.counters`). */
	diskCounters?: () => Promise<DiskCounters>;
	/** The units and the start of this box (`ops.facts`). */
	opsFacts?: () => Promise<OpsFacts>;
}

/** The events of several sources on one control session. */
function allEvents(...sources: (AgentEvents | null)[]): AgentEvents | null {
	const active = sources.filter((s): s is AgentEvents => s !== null);
	if (active.length === 0) return null;
	return {
		subscribe(push) {
			const stops = active.map((source) => source.subscribe(push));
			return () => {
				for (const stop of stops) stop();
			};
		},
	};
}

export function createAgentOps(deps: AgentDeps): AgentOps<typeof AGENT_OPS> {
	const allow = deps.helperAllow ?? AGENT_HELPER_OPS;
	const releases = deps.release
		? createReleaseHandlers({
				...deps.release,
				helper: deps.release.helper ?? deps.helper,
			})
		: null;
	const noReleases = (): never => {
		throw new NeoError("UNAVAILABLE", "Releases are not available here");
	};
	const net = createNetOps(deps.net);
	return {
		defs: AGENT_OPS,
		events: allEvents(vmEvents(deps.vm), dockerEvents(deps.docker)),
		handlers: {
			...createActivityHandlers(deps.activity),
			...createVmHandlers(deps.vm, deps.volumeLocks, {
				helper: deps.helper,
				helperAllow: allow,
				layers: deps.layers,
			}),
			...createDockerHandlers({
				docker: deps.docker,
				dockerHere: deps.dockerHere,
				stackLocks: deps.stacks?.locks ?? deps.stackLocks,
				sweepLogins: deps.sweepLogins,
				shell: deps.containerShell,
			}),
			...createStackHandlers(deps.stacks),
			...createDiskHandlers(deps.helper),
			"net.sink": (args, ctx) => net.sink(args, ctx),
			"net.source": (args, ctx) => net.source(args, ctx),
			"release.put": async (args, ctx) =>
				releases ? await releases.put(args, ctx) : noReleases(),
			"release.apply": async (args, ctx) =>
				releases ? await releases.apply(args, ctx) : noReleases(),
			"release.rollback": async (args, ctx) =>
				releases ? await releases.rollback(args, ctx) : noReleases(),
			"release.status": async (_args, _ctx) =>
				releases ? await releases.status() : noReleases(),
			"terminal.info": async () => {
				const name = deps.loginUser ? await deps.loginUser() : null;
				// the name goes into `ssh user@host` on box 1: only a plain account name is ever passed on
				const checked = BoxLoginUser.safeParse(name);
				if (!checked.success)
					throw new NeoError(
						"UNAVAILABLE",
						"This box does not say which account its terminal opens",
					);
				return { loginUser: checked.data };
			},
			// the counting of disk use on box 1: the same reader as for its own drives, without root
			"disk.counters": async () => {
				if (!deps.diskCounters)
					throw new NeoError(
						"UNAVAILABLE",
						"Disk counters cannot be read here",
					);
				return await deps.diskCounters();
			},
			"ops.facts": async () => {
				if (!deps.opsFacts)
					throw new NeoError(
						"UNAVAILABLE",
						"The services of this box cannot be read here",
					);
				return await deps.opsFacts();
			},
			"box.ping": async () => ({ t: deps.now() }),
			"box.info": () => deps.info(),
			"helper.call": async (args, ctx: AgentContext) => {
				if (!allow.includes(args.op))
					throw new NeoError(
						"FORBIDDEN",
						"This helper operation is not available from another box",
					);
				if (!deps.helper)
					throw new NeoError("UNAVAILABLE", "neo-helper is not available");
				return await deps.helper.call(args.op, args.args, {
					signal: ctx.signal,
					onProgress: ctx.progress,
				});
			},
		},
	};
}

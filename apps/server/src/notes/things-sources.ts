import { hostname } from "node:os";
import type { HostDrivers } from "@neo/host";
import {
	type BackupItemView,
	type Container,
	type Machine,
	type NasMount,
	type NotesThingFact,
	type NotesThingState,
	SELF_THING_ID,
	type SshServerView,
	type Stack,
} from "@neo/shared";
import type { AppServices } from "../context.js";
import type { Db } from "../db/open.js";
import { LookStore } from "../look/store.js";
import { isElsewhere } from "../stacks/boxes.js";
import type { StackService } from "../stacks/service.js";
import type { PartThing, ThingParts } from "./things.js";

// Where `things.ts` gets each kind from. Everything here reads what a part of neod already knows: no share is asked (their last
// known state), no other computer is connected to (saved servers, stacks on other boxes), nothing is started.

type State = readonly [NotesThingState, string];

const MACHINE: Record<Machine["state"], State> = {
	running: ["running", "Running"],
	paused: ["problem", "Paused"],
	stopped: ["stopped", "Stopped"],
	stopping: ["problem", "Stopping"],
	crashed: ["failed", "Crashed"],
	suspended: ["problem", "Suspended"],
};

const STACK: Record<Stack["state"], State> = {
	running: ["running", "Running"],
	partial: ["problem", "Partly running"],
	stopped: ["stopped", "Stopped"],
	crashloop: ["failed", "Crash loop"],
	starting: ["running", "Starting"],
	stopping: ["stopped", "Stopping"],
	updating: ["running", "Deploying"],
	"waiting-nas": ["problem", "Waiting for NAS"],
	"waiting-disk": ["problem", "Waiting for a disk"],
};

function containerState(c: {
	state: Container["state"];
	health: Container["health"];
}): State {
	switch (c.state) {
		case "running":
			return c.health === "unhealthy"
				? ["problem", "Unhealthy"]
				: ["running", "Running"];
		case "restarting":
			return ["failed", "Keeps restarting"];
		case "dead":
			return ["failed", "Dead"];
		case "paused":
			return ["problem", "Paused"];
		case "created":
			return ["stopped", "Not started"];
		default:
			return ["stopped", "Stopped"];
	}
}

function shareState(mount: NasMount): State {
	switch (mount.status.state) {
		case "mounted":
			return ["running", "Available"];
		case "unmounted":
			// An on-demand share mounts itself on first use: nothing is wrong, and neod does not wake the NAS to look.
			return ["stopped", mount.status.onDemand ? "Idle" : "Not mounted"];
		case "stalled":
			return ["problem", "Not answering"];
		case "failed":
			return ["failed", "Failed"];
		case "missing":
			return ["problem", "Unit missing"];
	}
}

const BACKUP: Record<BackupItemView["state"], State> = {
	protected: ["running", "Last run fine"],
	incomplete: ["problem", "Incomplete"],
	overdue: ["problem", "Overdue"],
	signin: ["problem", "Sign-in needed"],
	failed: ["failed", "Last run failed"],
	never: ["stopped", "Never run"],
	off: ["stopped", "Off"],
};

/** neod never connects to a saved server to look: only what the last connection and the open sessions say. */
function serverState(server: SshServerView): State {
	if (server.refused) return ["problem", "Sign-in refused"];
	if (server.last && !server.last.ok) return ["problem", "Last try failed"];
	if (server.sessions > 0 && server.last?.ok) return ["running", "Connected"];
	return ["unknown", "Not checked"];
}

const thing = (
	id: string,
	name: string,
	[state, word]: State,
	href: string | null,
): PartThing => ({ id, name, state, word, href });

const GIB = 1024;
const gb = (mib: number) => `${Math.round((mib / GIB) * 10) / 10} GB`;

function machineFacts(m: Machine): NotesThingFact[] {
	if (m.state !== "running" || m.offline)
		return [{ label: "Memory", value: gb(m.memoryMiB) }];
	const facts: NotesThingFact[] = [];
	if (typeof m.cpuPercent === "number")
		facts.push({ label: "Processor", value: `${Math.round(m.cpuPercent)} %` });
	facts.push({
		label: "Memory",
		value:
			typeof m.memoryUsedMiB === "number"
				? `${gb(m.memoryUsedMiB).replace(" GB", "")} of ${gb(m.memoryMiB)}`
				: gb(m.memoryMiB),
	});
	if (typeof m.startedAt === "number")
		facts.push({ label: "Running since", at: m.startedAt });
	return facts;
}

/** `stats` are never run for Notes, so a stack's card says what its containers do, not what they use. */
function stackFacts(s: Stack): NotesThingFact[] {
	const facts: NotesThingFact[] = [];
	if (s.containers)
		facts.push({
			label: "Containers",
			value: `${s.containers.up} of ${s.containers.total}`,
		});
	if (s.restarts10m > 0)
		facts.push({
			label: "Restarts in 10 minutes",
			value: String(s.restarts10m),
		});
	if (s.lastDeploy) facts.push({ label: "Last deploy", at: s.lastDeploy.at });
	return facts;
}

function backupFacts(i: BackupItemView): NotesThingFact[] {
	const facts: NotesThingFact[] = [];
	if (i.newest) {
		facts.push({ label: "Last good", at: i.newest.at });
		if (i.newest.bytes !== null)
			facts.push({ label: "Size", value: gb(i.newest.bytes / (GIB * GIB)) });
	}
	if (typeof i.nextRunAt === "number")
		facts.push({ label: "Next", at: i.nextRunAt });
	return facts;
}

type Containers = Awaited<ReturnType<HostDrivers["docker"]["containers"]>>;

/**
 * This server's stacks as the Docker app's list has them, from containers already read: the list's own code, on a stack
 * service that is told there are no live numbers, so that `docker stats` is never run. It shares everything else (jobs,
 * restarts seen, sleep, waiting for a NAS). Stacks on other computers are left out: nobody is asked about them.
 */
function hereWithoutStats(
	stacks: StackService,
	rows: ReturnType<StackService["store"]["list"]>,
	containers: Containers,
): Promise<Stack[]> {
	const here = rows.filter((r) => !isElsewhere(r));
	const { opts, views } = stacks as unknown as {
		opts?: { docker: HostDrivers["docker"] };
		views?: unknown;
	};
	// These two are the service's own. Should they change, the plain list still says the states, only with `docker stats`.
	if (!opts || typeof views !== "function") return stacks.list();
	const quiet = Object.create(stacks, {
		opts: {
			value: {
				...opts,
				docker: {
					containers: async () => containers,
					stats: async () => [],
				},
			},
		},
	}) as { views(rows: unknown[]): Promise<Stack[]> };
	return quiet.views(here);
}

const machineHref = (name: string) => `/machines/${encodeURIComponent(name)}`;
const stackHref = (name: string) => `/docker/${encodeURIComponent(name)}`;

export function thingParts(
	services: AppServices,
	deps: { db: Db; host: HostDrivers },
): ThingParts {
	const parts: ThingParts = {};

	parts.machine = async () => {
		const machines = services.machines;
		const self = thing(
			SELF_THING_ID,
			new LookStore(deps.db).local().name ?? hostname(),
			["running", "Running"],
			"/",
		);
		if (!machines) return [self];
		// Before the first read the list is empty: every machine would look deleted.
		if (!machines.loaded) throw new Error("the machines are not read yet");
		return [
			self,
			...machines.list().map((m) => ({
				...thing(
					m.id,
					m.name,
					m.offline ? ["unknown", "Its computer is away"] : MACHINE[m.state],
					machineHref(m.name),
				),
				facts: machineFacts(m),
			})),
		];
	};

	const stacks = services.stacks;
	if (stacks)
		parts.stack = async () => {
			const rows = stacks.store.list();
			const named = (id: string, name: string, state: State) =>
				thing(id, name, state, stackHref(name));
			// One read of the containers for all of it. The stack list reads a Docker that does not answer as "everything is
			// stopped": so ask first.
			let containers: Containers;
			try {
				containers = await deps.host.docker.containers({ all: true });
			} catch {
				return rows.map((r) => named(r.id, r.name, ["unknown", "Unknown"]));
			}
			const states = new Map(
				(await hereWithoutStats(stacks, rows, containers)).map((s) => [
					s.id,
					s,
				]),
			);
			return rows.map((r) => {
				const s = states.get(r.id);
				const facts = s ? { facts: stackFacts(s) } : {};
				const made = named(
					r.id,
					r.name,
					!s
						? ["unknown", "On another computer"]
						: s.sleep?.state === "asleep"
							? s.sleep.failed
								? ["failed", "Wake failed"]
								: ["stopped", "Asleep"]
							: STACK[s.state],
				);
				return { ...made, ...facts };
			});
		};

	if (services.dockerServices)
		// This server's containers, by name: an id changes when a container is made again.
		parts.container = async () =>
			(await deps.host.docker.containers({ all: true })).map((c) =>
				thing(c.name, c.name, containerState(c), "/docker/containers"),
			);

	const storage = services.storage;
	if (storage)
		parts.share = async () =>
			storage
				.known()
				.map((m) =>
					thing(m.spec.name, m.spec.name, shareState(m), "/disk/nas"),
				);

	const backups = services.backupItems;
	if (backups)
		parts.backup = async () =>
			backups.list().map((i) => ({
				...thing(
					i.id,
					i.name,
					i.running ? ["running", "Running now"] : BACKUP[i.state],
					`/backups/item/${encodeURIComponent(i.id)}`,
				),
				facts: backupFacts(i),
			}));

	const servers = services.sshServers;
	if (servers)
		parts.server = async () =>
			servers
				.list()
				.map((s) => thing(s.id, s.name, serverState(s), "/terminal/servers"));

	return parts;
}

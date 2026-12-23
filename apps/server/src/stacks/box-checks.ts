import { readFile } from "node:fs/promises";
import type { ComposeModel, ContainerRecord } from "@neo/host";
import { NeoError } from "@neo/shared/errors";

// What plan and apply look at on another box before they start something there (second-box phase 3): its ports, the names of its
// containers, and that a compose project of the stack's name there is the stack's own.

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Listening TCP and bound UDP sockets, as `/proc/net/*` prints them: the state and the port in hex. */
const SOCKET_FILES: [string, string][] = [
	["/proc/net/tcp", "0A"],
	["/proc/net/tcp6", "0A"],
	["/proc/net/udp", "07"],
	["/proc/net/udp6", "07"],
];

/** The ports something on this computer listens on. No root is needed; a file that cannot be read gives none. */
export async function listeningPorts(
	read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<Set<number>> {
	const out = new Set<number>();
	for (const [path, state] of SOCKET_FILES) {
		const text = await read(path).catch(() => "");
		for (const line of text.split("\n").slice(1)) {
			const fields = line.trim().split(/\s+/);
			const port = fields[1]?.split(":").pop();
			if (port && fields[3] === state) out.add(Number.parseInt(port, 16));
		}
	}
	return out;
}

/** The host ports a container list shows as published (`0.0.0.0:8080->80/tcp`). */
export function publishedPortsOf(
	containers: readonly Pick<ContainerRecord, "ports">[],
): Set<number> {
	const out = new Set<number>();
	for (const c of containers)
		for (const port of c.ports) {
			const found = /:(\d{1,5})->/.exec(port);
			if (found) out.add(Number(found[1]));
		}
	return out;
}

const portsOf = (service: Obj): number[] =>
	[
		...(Array.isArray(service.ports) ? service.ports : []).map((p) =>
			isObj(p) ? Number(p.published ?? p.target) : Number.NaN,
		),
		...(Array.isArray(service.expose) ? service.expose : []).map(Number),
	].filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);

/**
 * The port a stack would take on the box that somebody else holds, or null: its direct port, and for a service in the host's
 * network the ports it declares. `own`: the containers the stack has there now, whose ports are its own to take again.
 */
export function portInUse(o: {
	model: ComposeModel;
	directPort: number | null;
	listening: ReadonlySet<number>;
	own: readonly Pick<ContainerRecord, "ports" | "service" | "state">[];
}): number | null {
	const mine = publishedPortsOf(o.own);
	const running = new Set(
		o.own.filter((c) => c.state === "running").map((c) => c.service),
	);
	const wanted = o.directPort === null ? [] : [o.directPort];
	for (const [name, service] of Object.entries(o.model.services)) {
		if (!isObj(service) || service.network_mode !== "host") continue;
		// a container in the host's network shows no ports: a service that runs already holds its own
		if (!running.has(name)) wanted.push(...portsOf(service));
	}
	return wanted.find((p) => o.listening.has(p) && !mine.has(p)) ?? null;
}

export const portText = (port: number, box: string): string =>
	`Port ${port} is already in use on ${box}. Pick another port, or stop what listens there.`;

/**
 * Refuses when a compose project of the stack's name on the box is somebody else's: containers there that do not carry the
 * stack's id (D3).
 */
export function assertProjectIsOwn(
	containers: readonly Pick<ContainerRecord, "project" | "labels">[],
	stack: { id: string; name: string },
	box: string,
): void {
	const foreign = containers.some(
		(c) => c.project === stack.name && c.labels["dev.neo.stack"] !== stack.id,
	);
	if (foreign)
		throw new NeoError(
			"CONFLICT",
			`A compose project named ${stack.name} already runs on ${box}; neod leaves it alone`,
		);
}

/** A `container_name` of the model that a container of another app on the box has (D16); null when none is taken. */
export function takenContainerName(
	model: ComposeModel,
	containers: readonly Pick<ContainerRecord, "name" | "labels">[],
	stackId: string,
): string | null {
	const taken = new Set(
		containers
			.filter((c) => c.labels["dev.neo.stack"] !== stackId)
			.map((c) => c.name),
	);
	for (const service of Object.values(model.services)) {
		const name = isObj(service) ? service.container_name : undefined;
		if (typeof name === "string" && taken.has(name)) return name;
	}
	return null;
}

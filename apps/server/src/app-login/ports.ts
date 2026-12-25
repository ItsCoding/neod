import type { LoginPolicy, RouteOwner } from "@neo/shared";
import { eq } from "drizzle-orm";
import { parse } from "yaml";
import type { Db } from "../db/open.js";
import { stack, stackRevision } from "../db/schema.js";

// The ports of an address's app that are reached past the gateway. Whoever uses one writes the headers that say who signed in
// themselves, so an app with such a port is not told. neod sees the ports of a stack that stays on neod's networks: its
// direct port and what its override files publish. The rest it cannot see: a machine, a device, a stack with a network of
// its own or on the host's, and one whose deployed file is not there to read.

export type DirectPorts = { seen: true; ports: number[] } | { seen: false };

const UNSEEN: DirectPorts = { seen: false };

/** The risk keys of a file whose containers can be reached on addresses neod does not publish. */
const OWN_NETWORK = /^network_(driver|mode_host)(\||$)/;

/**
 * How a deploy ends that may have started containers and left no override text. A revision gets its text before the
 * containers are touched, but releases before did that only for one that succeeded or was handed over. One that waits for
 * an approval stopped before it started anything.
 */
const UNFINISHED = new Set(["failed", "cancelled", "interrupted"]);

/** The host ports the deployed override file publishes; null: the file cannot be read. */
function publishedBy(override: string): number[] | null {
	let document: unknown;
	try {
		// `!reset` and `!override` are Compose's own tags: their values are all that counts here
		document = parse(override, { logLevel: "error" });
	} catch {
		return null;
	}
	const services = (document as { services?: Record<string, unknown> } | null)
		?.services;
	const ports: number[] = [];
	for (const service of Object.values(services ?? {})) {
		const listed = (service as { ports?: unknown } | null)?.ports;
		for (const entry of Array.isArray(listed) ? listed : []) {
			// `address:host port:container port`, as neod writes it
			const port = Number(String(entry).split(":").at(-2));
			if (!Number.isInteger(port)) return null;
			ports.push(port);
		}
	}
	return ports;
}

/**
 * A planned direct port counts as open, and so does one that only a deploy will close. A revision newer than the deployed
 * one counts too: a deploy that failed late can have left its containers running, with ports neod may have no file of.
 */
export function directPorts(db: Db, owner: RouteOwner): DirectPorts {
	if (owner.kind === "panel" || owner.kind === "vscode")
		return { seen: true, ports: [] };
	if (owner.kind !== "stack") return UNSEEN;
	const row = db.select().from(stack).where(eq(stack.id, owner.id)).get();
	if (!row) return UNSEEN;
	const ports = new Set<number>();
	const planned = (row.direct as { hostPort?: unknown } | null)?.hostPort;
	if (typeof planned === "number") ports.add(planned);
	const deployed = row.deployedRev;
	const revisions = db
		.select({
			rev: stackRevision.rev,
			text: stackRevision.overrideText,
			risks: stackRevision.risks,
			result: stackRevision.result,
		})
		.from(stackRevision)
		.where(eq(stackRevision.stackId, row.id))
		.all();
	let doubt =
		deployed !== null && !revisions.find((r) => r.rev === deployed)?.text;
	for (const { rev, text, risks, result } of revisions) {
		if (deployed !== null && rev < deployed) continue;
		if (!text) {
			if (UNFINISHED.has(result)) doubt = true;
			continue;
		}
		const published = publishedBy(text);
		if (!published || risks?.some((key) => OWN_NETWORK.test(key))) doubt = true;
		for (const port of published ?? []) ports.add(port);
	}
	// a port neod does know of is said even so: no word of the owner covers it
	if (doubt && ports.size === 0) return UNSEEN;
	return { seen: true, ports: [...ports].sort((a, b) => a - b) };
}

/** Why an app that should be told who signed in is not: null when nothing stands against telling it. */
export type Held =
	{ reason: "direct-port"; ports: number[] } | { reason: "unconfirmed" };

export function identityHeld(
	db: Db,
	owner: RouteOwner,
	client: { policy: LoginPolicy; portsConfirmed: boolean },
): Held | null {
	if (!client.policy.tellApp) return null;
	const found = directPorts(db, owner);
	if (!found.seen)
		return client.portsConfirmed ? null : { reason: "unconfirmed" };
	return found.ports.length > 0
		? { reason: "direct-port", ports: found.ports }
		: null;
}

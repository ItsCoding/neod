import type { RouteOwner } from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { parse } from "yaml";
import type { Db } from "../db/open.js";
import { stack, stackRevision } from "../db/schema.js";

// The ports of an address's app that are reached past the gateway. Whoever uses one writes the headers that say who signed in
// himself, so an app with such a port is not told. A stack publishes nothing but its direct port (the override removes every
// other one), so those are known; a machine's and a device's are not.

export type DirectPorts = { seen: true; ports: number[] } | { seen: false };

const UNSEEN: DirectPorts = { seen: false };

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

/** A planned direct port counts as open, and so does one that only a deploy will close. */
export function directPorts(db: Db, owner: RouteOwner): DirectPorts {
	if (owner.kind === "panel" || owner.kind === "vscode")
		return { seen: true, ports: [] };
	if (owner.kind !== "stack") return UNSEEN;
	const row = db.select().from(stack).where(eq(stack.id, owner.id)).get();
	if (!row) return UNSEEN;
	const ports = new Set<number>();
	const planned = (row.direct as { hostPort?: unknown } | null)?.hostPort;
	if (typeof planned === "number") ports.add(planned);
	if (row.deployedRev !== null) {
		const override = db
			.select({ text: stackRevision.overrideText })
			.from(stackRevision)
			.where(
				and(
					eq(stackRevision.stackId, row.id),
					eq(stackRevision.rev, row.deployedRev),
				),
			)
			.get()?.text;
		if (override) {
			const published = publishedBy(override);
			if (!published) return UNSEEN;
			for (const port of published) ports.add(port);
		}
	}
	return { seen: true, ports: [...ports].sort((a, b) => a - b) };
}

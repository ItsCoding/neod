import {
	GatewayLabel,
	NeoError,
	ownerSlotOf,
	type RouteAccess,
	type RouteAuth,
	type RouteOwner,
	type RouteUpstream,
	requireTcpUpstream,
} from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { publicHostname, stackExposure } from "../db/schema.js";
import type { GatewayService } from "../gateway/service.js";
import { inCidr, type ProxyIpam } from "../stacks/ipam.js";
import type { StackStore } from "../stacks/store.js";

// 3.8: the internal routes of stacks. The gateway (2c) owns Caddy; this file only says which routes a stack has and
// which upstreams the gateway may accept for one. A route points at the stack's fixed address on neo-proxy.

export type StackOwner = Extract<RouteOwner, { kind: "stack" }>;
/** The owner of one route of a stack: `slot` is the id of the internal name's row. */
export const ownerOf = (stackId: string, slot: string): StackOwner => ({
	kind: "stack",
	id: stackId,
	slot,
});

/** The label a stack gets before the owner chooses one: its name, as a DNS label. */
export function defaultLabel(name: string): string {
	return name
		.replace(/_/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63);
}

/**
 * What the gateway may accept as the upstream of a stack's route: an IPv4 address inside the neo-proxy network that neo
 * has handed to a service of that stack, over plain http (the app sits behind Caddy on a network only neo's containers
 * and Caddy reach). Nothing else of this host or of the LAN can be published through a stack.
 */
export function stackUpstreamPolicy(
	ipam: ProxyIpam,
	proxySubnet: string,
): (upstream: RouteUpstream, owner?: RouteOwner) => void {
	return (given, owner) => {
		const upstream = requireTcpUpstream(given);
		// the dev server of an app is on a network of its own (not on neo-proxy): its address was given by the app builder
		// (`assignExternal`), which is the only way a row outside the proxy subnet gets in `stack_ip`
		const own = ipam.isExternalAddress(
			owner?.kind === "stack" ? owner.id : undefined,
			upstream.host,
		);
		if (!own && !inCidr(upstream.host, proxySubnet))
			throw new NeoError(
				"INVALID",
				"A stack's name must point at its address on neo-proxy",
			);
		// the address must belong to the stack that owns the route, not to some other stack
		if (
			!ipam
				.all()
				.some(
					(a) =>
						a.ip === upstream.host &&
						(owner?.kind !== "stack" || a.stackId === owner.id),
				)
		)
			throw new NeoError(
				"INVALID",
				"That neo-proxy address is not given to a service of this stack",
			);
		if (upstream.scheme !== "http" || upstream.tlsInsecure)
			throw new NeoError(
				"INVALID",
				"A stack's name is served over http from neo-proxy",
			);
	};
}

/**
 * The extra rule for a machine's web address (additive to 2c's own private-address check): a machine can never be
 * made to point into the Docker networks, or a name for a VM could reach a container that was not published.
 */
export function machineNoDockerPolicy(
	proxySubnet: string,
	lanSubnet: string,
): (upstream: RouteUpstream) => void {
	return (given) => {
		const upstream = requireTcpUpstream(given);
		for (const subnet of [proxySubnet, lanSubnet])
			if (inCidr(upstream.host, subnet))
				throw new NeoError(
					"INVALID",
					"A machine's web address cannot point into the Docker networks",
				);
	};
}

export interface RoutesDeps {
	db: Db;
	store: StackStore;
	gateway: GatewayService | undefined;
	ipam: ProxyIpam;
	clock: () => number;
	onError: (error: unknown) => void;
}

export type SyncResult = "put" | "removed" | "pending" | "skipped";

/** What a sync did, and which rows (by slot) it could not put or remove, with the error of each. */
export interface SyncReport {
	result: SyncResult;
	failed: Map<string, unknown>;
}

/** A route the stack should have now, as `putRoute` takes it (`slot` is the id of its exposure row). */
export interface Wanted {
	slot: string;
	label: GatewayLabel;
	upstream: RouteUpstream;
	access: RouteAccess;
	auth: RouteAuth;
}

/** The internal names of a stack in creation order (rowid), also the switched-off ones. */
export function exposuresOf(db: Db, stackId: string) {
	return db
		.select()
		.from(stackExposure)
		.where(eq(stackExposure.stackId, stackId))
		.orderBy(asc(sql`rowid`))
		.all();
}

/** The distinct services of the stack's enabled internal names, in creation order. */
export function publishedServices(db: Db, stackId: string): string[] {
	return [
		...new Set(
			exposuresOf(db, stackId)
				.filter((e) => e.enabled)
				.map((e) => e.service),
		),
	];
}

/**
 * The services of a stack that are on neo-proxy because an enabled internal name or an enabled public name needs them:
 * what the deploy gives a fixed address (the Compose override). Not filtered by the compose file: the deploy refuses an
 * internal name whose service is missing and skips a public one.
 */
export function servedServices(db: Db, stackId: string): string[] {
	const internal = publishedServices(db, stackId);
	const publicNames = db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.stackId, stackId))
		.all()
		.filter((h) => h.enabled && h.service)
		.map((h) => h.service as string);
	return [...new Set([...internal, ...publicNames])];
}

export class StackRoutes {
	constructor(private readonly d: RoutesDeps) {}

	/** Every internal name of the stack, creation order. */
	exposures(stackId: string) {
		return exposuresOf(this.d.db, stackId);
	}

	/** One internal name of the stack by its row id (`undefined` when the id is another stack's or unknown). */
	exposure(stackId: string, id: string) {
		return this.exposures(stackId).find((e) => e.id === id);
	}

	/**
	 * The routes the stack should have now: one per enabled name whose service has an address on neo-proxy. A name that
	 * is switched off, or has no address yet, has none. The upstream is always an address neo gave to this stack.
	 */
	wantedAll(stackId: string): Wanted[] {
		const wanted: Wanted[] = [];
		const held = this.d.ipam.forStack(stackId);
		for (const e of this.exposures(stackId)) {
			if (!e.enabled) continue;
			const address = held.find((a) => a.service === e.service);
			if (!address) continue;
			const label = GatewayLabel.safeParse(e.label);
			if (!label.success)
				throw new NeoError("INVALID", "That name cannot be used as an address");
			wanted.push({
				slot: e.id,
				label: label.data,
				upstream: {
					host: address.ip,
					port: e.port,
					scheme: "http",
					tlsInsecure: false,
				},
				access: e.access as RouteAccess,
				// kept in the exposure row, so a name switched off and on again never widens
				auth: e.auth,
			});
		}
		return wanted;
	}

	/** What the last sync of each stack could not do: stack id to "label: reason" lines. Empty once all rows are in place. */
	private readonly refused = new Map<string, string[]>();

	/** The rows of the stack that the last sync could not put (a label another owner holds, an address refused). */
	problems(stackId: string): string[] {
		return this.refused.get(stackId) ?? [];
	}

	/**
	 * Puts every wanted route of one stack and removes the routes of that stack whose slot has no wanted row. Without a
	 * configured gateway nothing is sent ("pending": the routes are put when the gateway becomes configured). Machine and
	 * panel routes are never touched.
	 *
	 * Every row is its own: a row whose route is refused (or whose stale route cannot be removed) lands in `failed` under
	 * its slot, and the other rows are synced all the same. The caller decides on the slot it is changing and reports the
	 * rest (they go to `onError` here, except the slot in `own`, which the caller reports as its own error).
	 */
	async sync(
		stackId: string,
		own?: string,
		/** What the name of `own` was, where its route was taken away and is put again. */
		stored?: RouteAuth,
	): Promise<SyncReport> {
		const failed = new Map<string, unknown>();
		let result: SyncResult;
		try {
			result = await this.syncRows(
				stackId,
				failed,
				own !== undefined && stored ? { slot: own, stored } : null,
			);
		} catch (error) {
			// not a row's trouble (the gateway status, the bulk removal): kept as the stack's problem, the caller decides
			this.refused.set(stackId, [
				error instanceof Error ? error.message : String(error),
			]);
			throw error;
		}
		const lines: string[] = [];
		for (const [slot, error] of failed) {
			if (slot !== own) this.d.onError(error);
			lines.push(
				`${this.exposure(stackId, slot)?.label ?? slot}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (lines.length > 0) this.refused.set(stackId, lines);
		else this.refused.delete(stackId);
		return { result, failed };
	}

	private async syncRows(
		stackId: string,
		failed: Map<string, unknown>,
		moved: { slot: string; stored: RouteAuth } | null,
	): Promise<SyncResult> {
		const gateway = this.d.gateway;
		if (!gateway) return "pending";
		const status = await gateway.status();
		const wanted = this.wantedAll(stackId);
		if (wanted.length === 0) {
			// a stack with nothing wanted publishes nothing, whatever the slot
			if ((await gateway.removeOwnerRoutes("stack", stackId)) === 0)
				return "skipped";
			return "removed";
		}
		// Stale routes first: a label one of them still holds may be the label another row takes now.
		const slots = new Set(wanted.map((w) => w.slot));
		for (const route of gateway.routesOf("stack", stackId)) {
			const slot = ownerSlotOf(route.owner);
			if (slots.has(slot)) continue;
			try {
				await gateway.removeRoute(route.owner);
			} catch (error) {
				failed.set(slot, error);
			}
		}
		if (!status.configured) return "pending";
		for (const { slot, ...route } of wanted) {
			try {
				await gateway.putRoute({
					owner: ownerOf(stackId, slot),
					...route,
					...(moved?.slot === slot ? { stored: moved.stored } : {}),
				});
			} catch (error) {
				failed.set(slot, error);
			}
		}
		return "put";
	}

	/** At start and when the gateway changes: every stack once, then the routes of stacks that are gone. */
	async syncAll(): Promise<void> {
		const gateway = this.d.gateway;
		if (!gateway) return;
		const ids = new Set(this.d.store.list().map((s) => s.id));
		for (const id of ids) {
			try {
				await this.sync(id);
			} catch (error) {
				this.d.onError(error);
			}
		}
		// Decision: every route on its own; route.owner carries the slot, so removeRoute takes exactly that route.
		for (const route of gateway.routes()) {
			if (route.owner.kind === "stack" && !ids.has(route.owner.id)) {
				try {
					await gateway.removeRoute(route.owner);
				} catch (error) {
					this.d.onError(error);
				}
			}
		}
	}

	async remove(stackId: string): Promise<void> {
		// Decision: all routes of the stack.
		this.refused.delete(stackId);
		await this.d.gateway?.removeOwnerRoutes("stack", stackId);
	}
}

import {
	type ExposureTier,
	type Machine,
	type MaintenanceTargetKind,
	RouteAccess,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import {
	gatewayRoute,
	publicHostname,
	stack,
	stackExposure,
} from "../db/schema.js";

// How far a target can be reached from outside (spec 6.4). One pure function over a set of facts read from the tables, so
// the rules are a table in a test. The highest tier wins.

/** `lan`: reachable from the LAN (a gateway name for anyone, a LAN port); `tailnet`: only through Tailscale. */
type NameAccess = "lan" | "tailnet";

export interface ExposureFacts {
	/** The public names (Cloudflare Tunnel): which stack, machine or the panel they open, and whether Access guards them. */
	hostnames: Array<{
		kind: string;
		stackId: string | null;
		machineId: string | null;
		enabled: boolean;
		withAccess: boolean;
	}>;
	stacks: Array<{
		id: string;
		name: string;
		/** `stack.direct` is set: a port on the host's LAN address. */
		direct: boolean;
		lanAccess: boolean;
	}>;
	/** The internal names of stacks (`stack_exposure`). */
	exposures: Array<{ stackId: string; enabled: boolean; access: NameAccess }>;
	/** The gateway routes (`gateway_route`) whose owner is a stack or a machine. */
	routes: Array<{ ownerKind: string; ownerRef: string; access: NameAccess }>;
	/** Machines with a NIC on the LAN bridge. */
	bridged: string[];
	/** Image reference to the names of the stacks that run it. */
	imageStacks: Record<string, string[]>;
}

export interface ExposureTarget {
	kind: Exclude<MaintenanceTargetKind, "neo">;
	/** The machine id of a VM, the image reference of an image; unused for the host. */
	ref?: string;
}

const ORDER: ExposureTier[] = [
	"public",
	"public-access",
	"lan",
	"tailnet",
	"internal",
];

/** The highest of the tiers; `internal` when there are none. */
function highest(tiers: ExposureTier[]): ExposureTier {
	for (const tier of ORDER) if (tiers.includes(tier)) return tier;
	return "internal";
}

export function exposureOf(
	target: ExposureTarget,
	facts: ExposureFacts,
): ExposureTier {
	const tiers: ExposureTier[] = [];
	const publicTier = (h: ExposureFacts["hostnames"][number]) =>
		h.withAccess ? "public-access" : "public";

	if (target.kind === "host") {
		// SSH and the gateway listen on the LAN address.
		tiers.push("lan");
		for (const h of facts.hostnames)
			if (h.enabled && h.kind === "panel") tiers.push(publicTier(h));
	} else if (target.kind === "vm") {
		const id = target.ref;
		for (const h of facts.hostnames)
			if (h.enabled && h.machineId !== null && h.machineId === id)
				tiers.push(publicTier(h));
		for (const route of facts.routes)
			if (route.ownerKind === "machine" && route.ownerRef === id)
				tiers.push(route.access);
		// A bridged VM has an address of its own on the LAN.
		if (id !== undefined && facts.bridged.includes(id)) tiers.push("lan");
	} else {
		const names = new Set(facts.imageStacks[target.ref ?? ""] ?? []);
		for (const s of facts.stacks) {
			if (!names.has(s.name)) continue;
			for (const h of facts.hostnames)
				if (h.enabled && h.stackId === s.id) tiers.push(publicTier(h));
			if (s.direct || s.lanAccess) tiers.push("lan");
			for (const e of facts.exposures)
				if (e.enabled && e.stackId === s.id) tiers.push(e.access);
			for (const route of facts.routes)
				if (route.ownerKind === "stack" && route.ownerRef === s.id)
					tiers.push(route.access);
		}
	}
	return highest(tiers);
}

/** A stored route access; one that does not read counts as LAN (never understate how far a name reaches). */
function accessOf(raw: unknown): NameAccess {
	const parsed = RouteAccess.safeParse(raw);
	return parsed.success && parsed.data.kind === "tailnet" ? "tailnet" : "lan";
}

export interface ExposureDeps {
	db: Db;
	machines: () => Machine[];
	/** Whether a machine has a NIC on the LAN bridge; a machine it cannot read counts as bridged. */
	isBridged: (machine: Machine) => Promise<boolean>;
	/** The images in use and the stacks (compose projects) that run them. */
	imageStacks: () => Promise<Record<string, string[]>>;
}

export async function loadExposureFacts(
	deps: ExposureDeps,
): Promise<ExposureFacts> {
	const { db } = deps;
	const bridged: string[] = [];
	for (const m of deps.machines()) {
		const yes = await deps.isBridged(m).catch(() => true);
		if (yes) bridged.push(m.id);
	}
	return {
		hostnames: db
			.select({
				kind: publicHostname.kind,
				stackId: publicHostname.stackId,
				machineId: publicHostname.machineId,
				enabled: publicHostname.enabled,
				accessAppId: publicHostname.accessAppId,
			})
			.from(publicHostname)
			.all()
			.map((h) => ({
				kind: h.kind,
				stackId: h.stackId,
				machineId: h.machineId,
				enabled: h.enabled,
				withAccess: h.accessAppId !== null && h.accessAppId !== "",
			})),
		stacks: db
			.select({
				id: stack.id,
				name: stack.name,
				direct: stack.direct,
				lanAccess: stack.lanAccess,
			})
			.from(stack)
			.all()
			.map((s) => ({
				id: s.id,
				name: s.name,
				direct: s.direct !== null && s.direct !== undefined,
				lanAccess: s.lanAccess,
			})),
		exposures: db
			.select({
				stackId: stackExposure.stackId,
				enabled: stackExposure.enabled,
				access: stackExposure.access,
			})
			.from(stackExposure)
			.all()
			.map((e) => ({
				stackId: e.stackId,
				enabled: e.enabled,
				access: accessOf(e.access),
			})),
		routes: db
			.select({
				ownerKind: gatewayRoute.ownerKind,
				ownerRef: gatewayRoute.ownerRef,
				access: gatewayRoute.access,
			})
			.from(gatewayRoute)
			.all()
			.map((r) => ({
				ownerKind: r.ownerKind,
				ownerRef: r.ownerRef,
				access: accessOf(r.access),
			})),
		bridged,
		imageStacks: await deps.imageStacks(),
	};
}

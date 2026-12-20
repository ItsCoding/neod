import {
	FLOW_MARK_MASK,
	FLOW_MARK_UNITS,
	type FlowDirection,
	type FlowOwnerKind,
	type FlowScope,
	HOST_OTHER_OWNER,
	type NameSource,
	type OwnerKey,
} from "@neo/shared";
import type { AggRow } from "./ipc.js";
import { classifyIp, type ScopeContext, scopeOf } from "./scope.js";

// Who a flow belongs to (docs/superpowers/specs/2026-11-23-network-flows-design.md, 3.5). conntrack knows addresses and a
// connmark; neo knows who owns which address:
//   containers  Docker's records: the address of each running container, kept with the time it had it (an address is reused
//               after its container is gone, so a flow is matched to who had the address then)
//   VMs         the address of a flow -> a MAC (from ARP and neighbour discovery, kept 24 h) -> the machine with that MAC
//   host        the connmark the installer's rules put on the host's own flows -> a unit; mark 0 is "host (other)"
// A flow is attributed from the initiator's side (outbound) and, when the other end is an owner too, from the responder's side
// (inbound): one flow between Caddy and a container is Caddy's outbound and the container's inbound.

const SLOP_MS = 5_000;
const KEEP_MS = 24 * 3_600_000;
const MAC_KEEP_MS = 24 * 3_600_000;

export const UNIT_LABELS: Readonly<Record<string, string>> = {
	caddy: "Caddy (gateway)",
	cloudflared: "cloudflared (tunnel)",
	dns: "Private DNS",
	neo: "neo",
	dockerd: "Docker engine",
	tailscaled: "Tailscale",
	sshd: "SSH",
	libvirtd: "libvirt",
};

export interface OwnerRef {
	owner: OwnerKey;
	label: string;
	kind: FlowOwnerKind;
}

interface ContainerEntry extends OwnerRef {
	/** The container's Docker id, to tell one that was recreated on the same address. */
	id: string;
	/** The container's name, shown as the peer when another owner talks to it. */
	name: string;
	from: number;
	to: number | null;
}

export interface ContainerRecordLike {
	id: string;
	name: string;
	stack: string | null;
	project: string | null;
	state: string;
	startedAt: number | null;
	networks: { name: string; ip: string | null }[];
}

export interface MachineLike {
	id: string;
	name: string;
	macs: string[];
	/** An address libvirt or the guest agent reported, when ARP has not told yet. */
	ip: string | null;
}

/** The owners behind addresses, over time. */
export class OwnerDirectory {
	private readonly byIp = new Map<string, ContainerEntry[]>();
	private machines: MachineLike[] = [];
	private readonly macByIp = new Map<string, { mac: string; at: number }>();
	private subnets: ((ip: string) => boolean)[] = [];

	/** Reads Docker's running containers: opens an entry for an address that has a new owner, closes one that is gone. */
	syncContainers(records: readonly ContainerRecordLike[], now: number): void {
		const live = new Map<string, ContainerRecordLike>();
		for (const r of records) {
			if (r.state !== "running") continue;
			for (const n of r.networks) if (n.ip) live.set(n.ip, r);
		}
		for (const [ip, entries] of this.byIp) {
			const open = entries.at(-1);
			if (open && open.to === null && live.get(ip)?.id !== open.id)
				open.to = now;
		}
		for (const [ip, r] of live) {
			const entries = this.byIp.get(ip) ?? [];
			const last = entries.at(-1);
			if (last && last.to === null && last.id === r.id) continue;
			const ref = containerRef(r);
			entries.push({
				...ref,
				id: r.id,
				name: r.name,
				// the first time we see an address we do not know when its container got it: from the start of time
				from: entries.length === 0 ? 0 : Math.min(now, r.startedAt ?? now),
				to: null,
			});
			this.byIp.set(ip, entries);
		}
		for (const [ip, entries] of this.byIp) {
			const kept = entries.filter((e) => e.to === null || e.to > now - KEEP_MS);
			if (kept.length === 0) this.byIp.delete(ip);
			else if (kept.length !== entries.length) this.byIp.set(ip, kept);
		}
	}

	/** The networks of Docker (and so of its containers), for telling a container address from a LAN one. */
	setDockerSubnets(contains: ((ip: string) => boolean)[]): void {
		this.subnets = contains;
	}

	syncMachines(machines: readonly MachineLike[]): void {
		this.machines = machines.map((m) => ({
			...m,
			macs: m.macs.map((x) => x.toLowerCase()),
		}));
	}

	/** An address and the MAC that said it was at it (ARP, neighbour discovery). */
	observeMac(ip: string, mac: string, at: number): void {
		if (this.macByIp.size > 20_000 && !this.macByIp.has(ip)) {
			for (const [k, v] of this.macByIp)
				if (at - v.at > MAC_KEEP_MS) this.macByIp.delete(k);
			if (this.macByIp.size > 20_000) return;
		}
		this.macByIp.set(ip, { mac: mac.toLowerCase(), at });
	}

	/** The addresses with a MAC seen at or after `sinceMs` (the LAN device list reads them; kept for 24 h at most). */
	macsSince(sinceMs: number): { ip: string; mac: string; at: number }[] {
		const out: { ip: string; mac: string; at: number }[] = [];
		for (const [ip, v] of this.macByIp)
			if (v.at >= sinceMs) out.push({ ip, mac: v.mac, at: v.at });
		return out;
	}

	/** Who had `ip` at time `ts`: the entry whose time range holds it (a few seconds of slack at both ends). */
	containerAt(ip: string, ts: number): (OwnerRef & { name: string }) | null {
		const entries = this.byIp.get(ip);
		if (!entries) return null;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (
				e &&
				ts >= e.from - SLOP_MS &&
				(e.to === null || ts <= e.to + SLOP_MS)
			)
				return e;
		}
		return null;
	}

	machineAt(ip: string, ts: number): OwnerRef | null {
		const seen = this.macByIp.get(ip);
		let m: MachineLike | undefined;
		if (seen && ts - seen.at <= MAC_KEEP_MS)
			m = this.machines.find((x) => x.macs.includes(seen.mac));
		m ??= this.machines.find((x) => x.ip === ip);
		return m
			? { owner: `vm:${m.id}` as OwnerKey, label: m.name, kind: "vm" }
			: null;
	}

	isContainerIp(ip: string): boolean {
		return this.byIp.has(ip) || this.subnets.some((contains) => contains(ip));
	}
}

function containerRef(r: ContainerRecordLike): OwnerRef {
	const stack = r.stack ?? r.project;
	return stack
		? { owner: `stack:${stack}` as OwnerKey, label: stack, kind: "stack" }
		: {
				owner: `container:${r.name}` as OwnerKey,
				label: r.name,
				kind: "container",
			};
}

/** The host's unit that a connmark names; mark 0 and unknown ids are "host (other)". */
export function unitOfMark(mark: number): OwnerRef {
	const unit = FLOW_MARK_UNITS[mark & FLOW_MARK_MASK];
	return unit
		? {
				owner: `unit:${unit}` as OwnerKey,
				label: UNIT_LABELS[unit] ?? unit,
				kind: "unit",
			}
		: { owner: HOST_OTHER_OWNER, label: "Host (other)", kind: "host" };
}

export interface AttributionContext {
	dir: OwnerDirectory;
	/** An address of this host: its interfaces, the Docker gateways, the tailnet address. */
	isHostIp(ip: string): boolean;
	/** An address inside a network of the host's interfaces (see `ScopeContext.isLanIp`). */
	isLanIp?(ip: string): boolean;
	/** Tailscale peers by address, named exactly by `tailscale status`. */
	tailscalePeers: ReadonlyMap<string, string>;
	/** The Caddy routes' hostnames by upstream `ip:port`. */
	routeHosts: ReadonlyMap<string, readonly string[]>;
	/** The port of Caddy's tunnel listener on loopback (cloudflared connects to it). */
	tunnelPort: number;
}

export interface Attribution extends OwnerRef {
	direction: FlowDirection;
	peerIp: string;
	/** A name that neo knows exactly (a container, a route, a tailnet peer, a service); otherwise null and the names apply. */
	localName: { name: string; source: NameSource } | null;
	port: number;
	proto: string;
	scope: FlowScope;
	/** What the owner received and sent in this row. */
	bytesIn: number;
	bytesOut: number;
	connections: number;
	/** The owner's own addresses in this flow, for checking that a DNS name was asked for by this owner. */
	sourceIps: string[];
}

export const TUNNEL_PEER_NAME = "Cloudflare tunnel";

export function attribute(
	row: AggRow,
	ts: number,
	ctx: AttributionContext,
): Attribution[] {
	const scopeCtx: ScopeContext = {
		isHostIp: ctx.isHostIp,
		isContainerIp: (ip) => ctx.dir.isContainerIp(ip),
		isLanIp: ctx.isLanIp,
	};
	const isHost = (ip: string) =>
		classifyIp(ip) === "loopback" || ctx.isHostIp(ip);
	const unit = unitOfMark(row.mark);

	const srcContainer = ctx.dir.containerAt(row.src, ts);
	const srcMachine = srcContainer ? null : ctx.dir.machineAt(row.src, ts);
	// the reply's source is the real responder, with or without NAT in between
	const respContainer = ctx.dir.containerAt(row.rsrc, ts);
	const respMachine = respContainer ? null : ctx.dir.machineAt(row.rsrc, ts);
	const srcIsHost = !srcContainer && !srcMachine && isHost(row.src);
	const respIsHost = !respContainer && !respMachine && isHost(row.rsrc);

	// the hop from cloudflared to Caddy on loopback: the mark flips between the two ends, so the owners are fixed
	let initiator: (OwnerRef & { name?: string }) | null =
		srcContainer ?? srcMachine ?? (srcIsHost ? unit : null);
	let responder: (OwnerRef & { name?: string }) | null =
		respContainer ?? respMachine ?? (respIsHost ? unit : null);
	let scopeOverride: FlowScope | null = null;
	let peerOverride: string | null = null;
	if (
		srcIsHost &&
		respIsHost &&
		classifyIp(row.dst) === "loopback" &&
		row.dport === ctx.tunnelPort
	) {
		initiator = unitOfMark(0x12);
		responder = unitOfMark(0x11);
		scopeOverride = "tunnel";
		peerOverride = TUNNEL_PEER_NAME;
	}
	// both ends on this host and not the tunnel: one row for the unit (mark), not two for the same thing
	if (
		initiator &&
		responder &&
		srcIsHost &&
		respIsHost &&
		scopeOverride === null
	)
		responder = null;

	// traffic inside one owner (the containers of a stack talking to each other) is nobody's news
	if (initiator && responder && initiator.owner === responder.owner) return [];
	const ref = (o: OwnerRef): OwnerRef => ({
		owner: o.owner,
		label: o.label,
		kind: o.kind,
	});
	const out: Attribution[] = [];
	const common = { proto: row.proto, connections: row.flows };
	const local = (name: string) => ({ name, source: "local" as const });

	if (initiator) {
		const peerIp = row.dst;
		// the name of the route is the most useful name for what Caddy talks to; then the container or machine; then the tailnet
		const route =
			initiator.owner === "unit:caddy" ? routeNameOf(row, ctx) : null;
		const peerName =
			peerOverride ??
			route ??
			respContainer?.name ??
			respMachine?.label ??
			null;
		out.push({
			...ref(initiator),
			...common,
			direction: "out",
			peerIp,
			localName: peerName ? local(peerName) : tailscaleName(peerIp, ctx),
			port: row.dport,
			scope: scopeOverride ?? scopeOf(peerIp, scopeCtx),
			bytesIn: row.bytesReply,
			bytesOut: row.bytesOrig,
			sourceIps: [row.src],
		});
	}
	if (responder) {
		const peerIp = row.src;
		const peerName = peerOverride ?? (initiator ? initiator.label : null);
		out.push({
			...ref(responder),
			...common,
			direction: "in",
			peerIp,
			localName: peerName ? local(peerName) : tailscaleName(peerIp, ctx),
			port: row.dport,
			scope: scopeOverride ?? scopeOf(peerIp, scopeCtx),
			bytesIn: row.bytesOrig,
			bytesOut: row.bytesReply,
			sourceIps: [row.rsrc],
		});
	}
	return out;
}

/** A tailnet peer is named exactly by `tailscale status`. */
function tailscaleName(
	ip: string,
	ctx: AttributionContext,
): { name: string; source: NameSource } | null {
	const peer = ctx.tailscalePeers.get(ip);
	return peer ? { name: peer, source: "tailscale" } : null;
}

/** The hostname of the Caddy route that points at the address of a flow from Caddy; null when it is not one. */
export function routeNameOf(
	row: Pick<AggRow, "dst" | "dport">,
	ctx: Pick<AttributionContext, "routeHosts">,
): string | null {
	return ctx.routeHosts.get(`${row.dst}:${row.dport}`)?.[0] ?? null;
}

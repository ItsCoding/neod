import { existsSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import type { HostDrivers } from "@neo/host";
import { isUnixUpstream } from "@neo/shared";
import type { Db } from "../db/open.js";
import type { GatewayService } from "../gateway/service.js";
import { createGeoipUpdateJob } from "../jobs/kinds/geoip-update.js";
import type { JobImpl, JobService } from "../jobs/service.js";
import type { Timers } from "../metrics/service.js";
import { OwnerDirectory } from "./attribute.js";
import type { ChildOptions } from "./child.js";
import { GEOIP_DIR, GeoIp } from "./geoip.js";
import { NameMap } from "./names.js";
import {
	type NetflowsInputs,
	type NetflowsProbe,
	NetflowsService,
} from "./service.js";
import { FlowStore } from "./store.js";
import { forkChild, inProcessChild, Supervisor } from "./supervisor.js";

export interface NetflowsWiringOptions {
	db: Db;
	host: HostDrivers;
	clock?: () => number;
	/** The gateway's routes name the hop from Caddy to a service. */
	gateway?: Pick<GatewayService, "routes">;
	jobs?: Pick<JobService, "register" | "start">;
	/** Which sources of owners exist: the Docker and machines features. */
	docker: boolean;
	machines: boolean;
	/** The port of Caddy's tunnel listener on loopback. */
	tunnelPort: number;
	/** Where the GeoIP databases are (default `/var/lib/neo/geoip`). */
	geoipDir?: string;
	/** A shorter learning period than the day (tests). */
	learningMs?: number;
	timers?: Timers;
	/** Tuning of the in-process child on the mock host (a shorter window for tests). */
	childTuning?: Partial<ChildOptions>;
	onError: (error: unknown) => void;
}

export interface NetflowsWiring {
	service: NetflowsService;
	start(): void;
	stop(): void;
}

const MAC_KEEP_MS = 5 * 60_000;

/** The kernel and the file system as they are. */
export const realProbe: NetflowsProbe = {
	read(path) {
		try {
			return readFileSync(path, "utf8").slice(0, 64);
		} catch {
			return null;
		}
	},
	exists: (path) => existsSync(path),
};

/** The mock host has no kernel to ask: every prerequisite is there, and the sockets are the scripted source. */
const mockProbe: NetflowsProbe = { read: () => "1", exists: () => true };

/**
 * The folder of the GeoIP databases and the length of the learning period. Another folder and a shorter period are for the e2e
 * specs on the mock host: a real host always reads `/var/lib/neo/geoip` and learns for a day, whatever the environment says.
 */
export function netflowsOverrides(
	mock: boolean,
	given: { geoipDir?: string; learningMs?: number },
): { geoipDir: string; learningMs: number | undefined } {
	if (!mock) return { geoipDir: GEOIP_DIR, learningMs: undefined };
	const ms = given.learningMs;
	return {
		geoipDir: given.geoipDir ?? GEOIP_DIR,
		learningMs:
			ms !== undefined && Number.isFinite(ms) && ms > 0 ? ms : undefined,
	};
}

export function createNetflows(o: NetflowsWiringOptions): NetflowsWiring {
	const clock = o.clock ?? Date.now;
	const scripted = o.host.netflows.scripted;
	const { geoipDir, learningMs } = netflowsOverrides(scripted !== null, o);
	const geoip = new GeoIp(geoipDir);
	const supervisor = new Supervisor({
		spawn: scripted
			? inProcessChild(scripted, o.childTuning)
			: () => forkChild(),
		now: clock,
	});
	// the store asks the service whether the learning period runs; the service needs the store: one is made first
	let learning: () => number | null = () => null;
	const store = new FlowStore(o.db, { learningUntil: () => learning() });
	let gatewayHops: string[] = [];

	const inputs: NetflowsInputs = {
		containers: async () =>
			o.docker ? await o.host.docker.containers({ all: false }) : [],
		machines: async () => {
			if (!o.machines) return [];
			const now = clock();
			const list = await o.host.vm.list();
			const out = [];
			for (const m of list) {
				let macs = macCache.get(m.id);
				if (!macs || now - macs.at > MAC_KEEP_MS) {
					const detail = await o.host.vm.get(m.name).catch(() => null);
					macs = { at: now, macs: detail?.nics.map((n) => n.mac) ?? [] };
					macCache.set(m.id, macs);
				}
				out.push({ id: m.id, name: m.name, macs: macs.macs, ip: m.ip });
			}
			return out;
		},
		dockerSubnets: async () => {
			if (!o.docker) return [];
			const networks = await o.host.docker.networks();
			gatewayHops = networks.flatMap((n) =>
				n.subnets.flatMap((s) => (s.gateway ? [s.gateway] : [])),
			);
			return networks.flatMap((n) => n.subnets.map((s) => s.subnet));
		},
		tailscalePeers: async () => {
			const status = await o.host.tailscale.status();
			selfTailscale = [status.ipv4, status.ipv6].filter(
				(ip): ip is string => ip !== null,
			);
			const peers = new Map<string, string>();
			for (const p of status.peers)
				for (const ip of p.ips) peers.set(ip, p.name);
			return peers;
		},
		routeHosts: () => {
			const hosts = new Map<string, string[]>();
			for (const r of o.gateway?.routes() ?? []) {
				if (isUnixUpstream(r.upstream)) continue;
				const key = `${r.upstream.host}:${r.upstream.port}`;
				hosts.set(key, [...(hosts.get(key) ?? []), r.label]);
			}
			return hosts;
		},
		hostIps: () => {
			const ips = new Set<string>([...gatewayHops, ...selfTailscale]);
			for (const list of Object.values(networkInterfaces()))
				for (const a of list ?? []) ips.add(a.address);
			return ips;
		},
		lanCidrs: () => {
			const cidrs: string[] = [];
			for (const list of Object.values(networkInterfaces()))
				for (const a of list ?? []) if (!a.internal) cidrs.push(a.cidr ?? "");
			return cidrs.filter((c) => c !== "");
		},
		tunnelPort: () => o.tunnelPort,
	};
	const macCache = new Map<string, { at: number; macs: string[] }>();
	let selfTailscale: string[] = [];

	const jobs = o.jobs;
	jobs?.register(
		createGeoipUpdateJob(() => ({
			dir: geoipDir,
			now: clock,
			onUpdated: () => geoip.reload(),
		})) as JobImpl<unknown>,
	);
	const service = new NetflowsService({
		db: o.db,
		clock,
		store,
		geoip,
		names: new NameMap({ now: clock }),
		dir: new OwnerDirectory(),
		supervisor,
		inputs,
		probe: scripted ? mockProbe : realProbe,
		startGeoipUpdate: jobs
			? async () => ({ id: (await jobs.start("geoip.update", {})).id })
			: undefined,
		// the mock host never reaches for the internet on its own
		autoGeoip: !scripted,
		learningMs,
		timers: o.timers,
		onError: o.onError,
	});
	learning = () => service.learningUntil();
	return {
		service,
		start: () => service.start(),
		stop: () => service.stop(),
	};
}

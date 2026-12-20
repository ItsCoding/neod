import { networkInterfaces } from "node:os";
import type { HostDrivers } from "@neo/host";
import type { CloudflareService } from "../cloudflare/service.js";
import type { Db } from "../db/open.js";
import { type AttachedNet, kindOfInterface } from "../desktop/app-target.js";
import type { StorageService } from "../storage/service.js";
import { type BuiltinDeps, builtinProbe } from "./builtins.js";
import type { ConnectivityEventSink } from "./events.js";
import type { ProbeNetContext } from "./policy.js";
import type { PingOutcome, ProbeResult, ProberDeps } from "./probes.js";
import { Prober } from "./probes.js";
import { OutageStore, ResultStore } from "./results.js";
import { ConnectivityService, type ProbeSpec } from "./service.js";
import { TargetStore } from "./targets.js";

/** What the app keeps of the connectivity monitor: the service, the target list and the address rules. */
export interface ConnectivityParts {
	service: ConnectivityService;
	targets: TargetStore;
	net: ProbeNetContext & { refresh(): Promise<void> };
	resolve4?: (name: string) => Promise<string[]>;
	start(): Promise<void>;
	stop(): void;
}

export interface ConnectivityOptions {
	/** The mock host answers every probe itself: no packet leaves the machine that runs it. */
	mock?: boolean;
	/** Replaces the probe altogether (tests). */
	probe?: (spec: ProbeSpec) => Promise<ProbeResult>;
	resolve4?: (name: string) => Promise<string[]>;
	/** Where an attention item sends the owner. */
	attentionHref?: string;
	events?: ConnectivityEventSink;
	tickMs?: number;
}

const DOCKER_DEFAULT_BRIDGE = "172.17.0.0/16";
const NET_REFRESH_MS = 5 * 60_000;
const FIRST_REFRESH_WAIT_MS = 2000;

/** The addresses and networks of this host, from its interfaces and Docker's networks, re-read every five minutes. */
export function createNetContext(
	host: Pick<HostDrivers, "docker">,
	interfaces: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
): ProbeNetContext & { refresh(): Promise<void> } {
	let dockerNets: AttachedNet[] = [];
	const own = (): string[] =>
		Object.values(interfaces())
			.flat()
			.filter((i) => i?.family === "IPv4")
			.map((i) => i?.address ?? "");
	const fromInterfaces = (): AttachedNet[] =>
		Object.entries(interfaces()).flatMap(([name, list]) =>
			(list ?? [])
				.filter((i) => i.family === "IPv4" && !i.internal)
				.map((i) => ({
					cidr: i.cidr ?? "",
					kind: kindOfInterface(name),
					name,
				})),
		);
	return {
		ownAddresses: own,
		attached: () => [
			{ cidr: DOCKER_DEFAULT_BRIDGE, kind: "docker", name: "docker0" },
			...dockerNets,
			...fromInterfaces().filter((n) => n.cidr !== ""),
		],
		async refresh() {
			try {
				dockerNets = (await host.docker.networks()).flatMap((net) =>
					net.subnets.map((s) => ({
						cidr: s.subnet,
						kind: "docker" as const,
						name: `docker:${net.name}`,
					})),
				);
			} catch {
				// keep the last picture: the check stays as strict as it was
			}
		},
	};
}

/** Probe primitives of the mock host: a deterministic, plausible answer and no traffic. */
function mockPrimitives(): Pick<
	ProberDeps,
	"ping" | "connect" | "https" | "dns" | "resolve4"
> {
	const wobble = (seed: string, base: number) =>
		base + [...seed].reduce((n, c) => (n + c.charCodeAt(0)) % 9, 0);
	return {
		ping: async (ip): Promise<PingOutcome> => ({
			kind: "reply",
			ms: wobble(ip, 7),
		}),
		connect: async (ip) => ({ ok: true, ms: wobble(ip, 5) }),
		https: async (ask) => ({ status: 204, ms: wobble(ask.hostname, 24) }),
		dns: async (_server, name) => ({ ms: wobble(name, 6) }),
		resolve4: async () => ["93.184.216.34"],
	};
}

export function createConnectivity(
	d: {
		db: Db;
		clock: () => number;
		host: HostDrivers;
		storage?: Pick<StorageService, "reachability">;
		cloudflare: () => Pick<CloudflareService, "tunnelReadiness"> | undefined;
		onError: (what: string, error: unknown) => void;
	},
	o: ConnectivityOptions = {},
): ConnectivityParts {
	const net = createNetContext(d.host);
	const prober = new Prober({
		net,
		clock: d.clock,
		resolve4: o.resolve4,
		...(o.mock ? mockPrimitives() : {}),
	});
	const builtins: BuiltinDeps = {
		router: () => d.host.addresses.router(),
		tunnel: async () => (await d.cloudflare()?.tunnelReadiness()) ?? null,
		tailscale: async () => {
			const status = await d.host.tailscale.status();
			return { installed: status.installed, backend: status.backend };
		},
		nas: async () => d.storage?.reachability() ?? { servers: [], stalled: [] },
		prober,
	};
	const probe =
		o.probe ??
		(async (spec: ProbeSpec): Promise<ProbeResult> =>
			spec.kind === "builtin" && spec.builtin
				? builtinProbe(spec.builtin, spec.timeoutMs, builtins)
				: prober.probe({
						kind: spec.kind as "icmp" | "tcp" | "https" | "dns",
						host: spec.host,
						port: spec.port,
						url: spec.url,
						expectStatus: spec.expectStatus,
						query: spec.query,
						timeoutMs: spec.timeoutMs,
					}));
	const targets = new TargetStore(d.db, d.clock);
	const service = new ConnectivityService({
		db: d.db,
		clock: d.clock,
		targets,
		results: new ResultStore(d.db),
		outages: new OutageStore(d.db),
		probe,
		events: o.events,
		onError: d.onError,
		attentionHref: o.attentionHref,
		tickMs: o.tickMs,
	});
	let refresher: ReturnType<typeof setInterval> | undefined;
	return {
		service,
		targets,
		net,
		resolve4: o.resolve4,
		async start() {
			// The first picture of the Docker networks is wanted before the first probe, but a hung Docker daemon must not hold
			// up neo's start (or its listen): wait for it a moment at most, the refresh goes on and the interval repeats it.
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				net.refresh(),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, FIRST_REFRESH_WAIT_MS);
				}),
			]);
			clearTimeout(timer);
			service.start();
			refresher = setInterval(() => void net.refresh(), NET_REFRESH_MS);
			refresher.unref?.();
		},
		stop() {
			if (refresher) clearInterval(refresher);
			refresher = undefined;
			service.stop();
		},
	};
}

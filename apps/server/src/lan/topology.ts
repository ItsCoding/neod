import type { LanInterface } from "@neo/host";
import type {
	DockerNetwork,
	DockerRef,
	LanDevice,
	LanTopology,
	Machine,
	MachineDetail,
	TailscaleStatus,
	VmRef,
} from "@neo/shared";

// What the Overview graph draws: the LAN's devices from the LAN service, and what lives inside neo (machines, Docker networks and
// their LAN-block switch, Tailscale peers) from the services that already know it. Every source that fails or is off gives an
// empty list: the graph is a picture, it must not stop at the first missing piece.

export interface TopologyDeps {
	lan: {
		devices(): LanDevice[];
		lanInfo(): LanTopology["lan"];
		gateway(): LanTopology["gateway"];
	};
	interfaces(): LanInterface[];
	hostname(): string;
	machines?: {
		list(): Machine[];
		get(name: string): Promise<MachineDetail>;
	};
	docker?: { list(): Promise<DockerNetwork[]> };
	stacks?: { get(name: string): Promise<{ lanAccess: boolean } | null> };
	tailscale?: () => Promise<TailscaleStatus>;
	/** Keeps the slow sources (machine details, Docker, Tailscale) between calls. Without one every call reads them again. */
	cache?: SourceCache;
}

/** How long the slow sources of the picture are kept: machines and Docker 5 s, the Tailscale peers 30 s. */
export const SOURCE_TTL_MS = {
	machines: 5_000,
	docker: 5_000,
	tailnet: 30_000,
};

export interface SourceCache {
	/** The value of `key` read less than `ttlMs` ago, else the result of `load`. A call that is already running is shared. A throw is not kept. */
	memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T>;
}

export function createSourceCache(now: () => number = Date.now): SourceCache {
	const done = new Map<string, { at: number; value: unknown }>();
	const running = new Map<string, Promise<unknown>>();
	return {
		memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
			const hit = done.get(key);
			if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.value as T);
			const shared = running.get(key);
			if (shared) return shared as Promise<T>;
			const call = load()
				.then((value) => {
					done.set(key, { at: now(), value });
					return value;
				})
				.finally(() => running.delete(key));
			running.set(key, call);
			return call;
		},
	};
}

/** The value of a source, or `fallback` when it throws. */
async function orElse<T>(read: () => T | Promise<T>, fallback: T): Promise<T> {
	try {
		return await read();
	} catch {
		return fallback;
	}
}

async function vmRefs(
	machines: NonNullable<TopologyDeps["machines"]>,
): Promise<{ bridged: VmRef[]; nat: VmRef[] }> {
	const bridged: VmRef[] = [];
	const nat: VmRef[] = [];
	const list = await orElse(() => machines.list(), [] as Machine[]);
	const details = await Promise.all(
		list.map((m) => orElse(() => machines.get(m.name), null)),
	);
	list.forEach((m, i) => {
		const ref = (mac: string): VmRef => ({
			name: m.name,
			title: m.title ?? m.name,
			mac: mac.toLowerCase(),
			ip: m.ip,
			running: m.state === "running",
		});
		const nics = details[i]?.nics ?? [];
		const onBridge = nics.find((n) => n.source.kind === "bridge");
		const onNat = nics.find((n) => n.source.kind === "nat");
		if (onBridge) bridged.push(ref(onBridge.mac));
		if (onNat) nat.push(ref(onNat.mac));
	});
	return { bridged, nat };
}

async function dockerRefs(
	docker: NonNullable<TopologyDeps["docker"]>,
	stacks: TopologyDeps["stacks"],
): Promise<DockerRef[]> {
	const networks = await orElse(() => docker.list(), [] as DockerNetwork[]);
	const shown = networks.filter((n) => !n.system);
	// A network of a stack follows the stack's LAN switch; any other network has no way onto the LAN. The lookups run side by side.
	const found = await Promise.all(
		shown.map((n) =>
			n.stack
				? orElse(() => stacks?.get(n.stack as string) ?? null, null)
				: Promise.resolve(null),
		),
	);
	return shown.map(
		(n, i): DockerRef => ({
			network: n.name,
			stack: n.stack,
			containers: n.containers,
			lanBlocked: found[i] ? !found[i].lanAccess : true,
		}),
	);
}

/**
 * What the caller's access policy hides on their network: the details of another app. A hidden part stays in the picture as plain
 * numbered nodes of its kind ("VM 1", "Docker network 1", "Peer 1") without name, title, MAC, address, state or stack.
 */
export interface TopologyHide {
	/** The `machines` app is hidden: VM names, titles, MACs, addresses and running state. */
	machines?: boolean;
	/** The `docker` app is hidden: network and stack names. */
	docker?: boolean;
	/** The app that exposes the Tailscale peers (`publishing`, via `network.tailscale.status`) is hidden: peer names and addresses. */
	tailnet?: boolean;
}

function blankVms(vms: { bridged: VmRef[]; nat: VmRef[] }): {
	bridged: VmRef[];
	nat: VmRef[];
} {
	let n = 0;
	const blank = (): VmRef => {
		n += 1;
		return {
			name: `VM ${n}`,
			title: `VM ${n}`,
			mac: "",
			ip: null,
			running: false,
		};
	};
	return { bridged: vms.bridged.map(blank), nat: vms.nat.map(blank) };
}

export async function buildTopology(
	d: TopologyDeps,
	hide: TopologyHide = {},
): Promise<LanTopology> {
	const lan = d.lan.lanInfo();
	const own = d.interfaces().find((i) => i.name === lan.iface);
	// The slow sources are read once per few seconds for everyone; what a caller may see is cut out afterwards.
	const memo = <T>(key: keyof typeof SOURCE_TTL_MS, load: () => Promise<T>) =>
		d.cache ? d.cache.memo(key, SOURCE_TTL_MS[key], load) : load();
	const { machines, docker: dockerSource, stacks, tailscale } = d;
	const [vms, docker, tailnet] = await Promise.all([
		machines
			? memo("machines", () => vmRefs(machines))
			: Promise.resolve({ bridged: [] as VmRef[], nat: [] as VmRef[] }),
		dockerSource
			? memo("docker", () => dockerRefs(dockerSource, stacks))
			: Promise.resolve([] as DockerRef[]),
		tailscale
			? // a failed read is not kept: the next call asks again
				orElse(
					() =>
						memo("tailnet", async () => {
							const status = await tailscale();
							return status.backend === "running"
								? status.peers.map((p) => ({ name: p.name, ips: p.ips }))
								: [];
						}),
					[] as { name: string; ips: string[] }[],
				)
			: Promise.resolve([] as { name: string; ips: string[] }[]),
	]);
	const shownVms = hide.machines ? blankVms(vms) : vms;
	return {
		lan,
		gateway: d.lan.gateway(),
		neo: { name: d.hostname(), ip: lan.address, mac: own?.mac ?? "" },
		// a device that is a neo machine's NIC carries the machine's name, MAC and address: not shown without the machines app
		devices: d.lan.devices().filter((x) => !(hide.machines && x.vm)),
		inside: {
			bridgedVms: shownVms.bridged,
			natVms: shownVms.nat,
			docker: hide.docker
				? docker.map(
						(_, i): DockerRef => ({
							network: `Docker network ${i + 1}`,
							stack: null,
							containers: 0,
							lanBlocked: false,
						}),
					)
				: docker,
		},
		tailnet: hide.tailnet
			? tailnet.map((_, i) => ({ name: `Peer ${i + 1}`, ips: [] }))
			: tailnet,
	};
}

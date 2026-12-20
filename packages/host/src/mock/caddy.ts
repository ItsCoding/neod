import { NeoError } from "@neo/shared";
import type {
	CaddyAdmin,
	HostAddresses,
	TailscaleDriver,
	UnitControl,
} from "../ports.js";
import { GATEWAY_UNITS, type NeoUnit } from "../real/units.js";

export interface MockCaddyOptions {
	/** The configuration Caddy starts with. Default: the bootstrap (the admin socket only). */
	initial?: object;
	/** `false`: every call is UNAVAILABLE (Caddy is not running). */
	running?: boolean;
}

export const MOCK_CADDY_BOOTSTRAP = {
	admin: { listen: "unix//run/neo-caddy/admin.sock|0660" },
};

/** What the tests read back of the mock: the loads it has seen, and the running configuration. */
export interface MockCaddy extends CaddyAdmin {
	readonly loads: Array<{ config: object; force: boolean }>;
	/** Makes the next `config()` answer something else (a Caddy that did not take what it was given). */
	setReadback(config: object | null): void;
	setRunning(running: boolean): void;
	/** What `upstreams()` answers: requests in flight at an address. */
	setInFlight(address: string, requests: number): void;
}

/** In-memory Caddy: `load` replaces the configuration, `config` returns it (as a copy), like the real admin API. */
export function createMockCaddy(opts: MockCaddyOptions = {}): MockCaddy {
	let current: object = structuredClone(opts.initial ?? MOCK_CADDY_BOOTSTRAP);
	let running = opts.running ?? true;
	let readback: object | null = null;
	const loads: Array<{ config: object; force: boolean }> = [];
	const inFlight = new Map<string, number>();
	const up = () => {
		if (!running)
			throw new NeoError(
				"UNAVAILABLE",
				"Caddy is not running (sudo systemctl status neo-caddy)",
			);
	};
	return {
		loads,
		setReadback(config) {
			readback = config;
		},
		setRunning(value) {
			running = value;
		},
		async ping() {
			up();
			return { version: "v2.11.8" };
		},
		async load(config, loadOpts) {
			up();
			loads.push({
				config: structuredClone(config),
				force: loadOpts?.force === true,
			});
			current = structuredClone(config);
		},
		async config() {
			up();
			return structuredClone(readback ?? current);
		},
		setInFlight(address, requests) {
			inFlight.set(address, requests);
		},
		async upstreams() {
			up();
			return [...inFlight].map(([address, requests]) => ({
				address,
				requests,
			}));
		},
	};
}

export interface MockUnits extends UnitControl {
	readonly calls: Array<{ verb: "start" | "stop" | "restart"; unit: NeoUnit }>;
}

/** Units that are all inactive until started. */
export function createMockUnits(active: NeoUnit[] = []): MockUnits {
	const state = new Set<NeoUnit>(active);
	const calls: MockUnits["calls"] = [];
	const check = (unit: string): NeoUnit => {
		if (!(GATEWAY_UNITS as readonly string[]).includes(unit))
			throw new NeoError("INVALID", "That is not a unit neod may control");
		return unit as NeoUnit;
	};
	return {
		calls,
		async start(unit) {
			calls.push({ verb: "start", unit: check(unit) });
			state.add(unit);
		},
		async stop(unit) {
			calls.push({ verb: "stop", unit: check(unit) });
			state.delete(unit);
		},
		async restart(unit) {
			calls.push({ verb: "restart", unit: check(unit) });
			state.add(unit);
		},
		async isActive(unit) {
			return state.has(check(unit));
		},
	};
}

export interface MockAddressesOptions {
	lan?: string | null;
	lanCidr?: string | null;
	/** The default gateway (default: the click dummy's router, 192.168.1.1). */
	router?: string | null;
	/** The nameservers of the host (default: the router). */
	resolvers?: string[];
	tailscale: TailscaleDriver;
}

/** The click dummy's LAN address and the mock Tailscale driver's. */
export function createMockAddresses(opts: MockAddressesOptions): HostAddresses {
	const lan = opts.lan === undefined ? "192.168.1.20" : opts.lan;
	return {
		async lan() {
			return lan;
		},
		async lanCidr() {
			return opts.lanCidr === undefined
				? lan === null
					? null
					: "192.168.1.0/24"
				: opts.lanCidr;
		},
		async tailscale() {
			const status = await opts.tailscale.status();
			return status.backend === "running" ? status.ipv4 : null;
		},
		async localNetworks() {
			return lan === null ? [] : [{ name: "br0", cidr: "192.168.1.0/24" }];
		},
		async router() {
			return opts.router === undefined ? "192.168.1.1" : opts.router;
		},
		async resolvers() {
			return opts.resolvers ?? ["192.168.1.1"];
		},
	};
}

import { reverse as dnsReverse } from "node:dns/promises";
import type { HostDrivers } from "@neo/host";
import type { Machine, MachineDetail } from "@neo/shared";
import { ping } from "../connectivity/probes.js";
import type { Db } from "../db/open.js";
import { LanService } from "./service.js";

/** What the app keeps of the LAN module: the service and its start and stop. */
export interface LanParts {
	service: LanService;
	start(): void;
	stop(): void;
}

export interface LanOptions {
	/**
	 * The real host resolves names and pings. Only main.ts opts in: without it (tests, scripts, the mock host) no name is looked
	 * up at the resolver and no ping is sent.
	 */
	real?: boolean;
	reverse?: (ip: string) => Promise<string[]>;
	ping?: (ip: string, timeoutMs: number) => Promise<{ ok: boolean }>;
	setTimer?: typeof setInterval;
	clearTimer?: typeof clearInterval;
}

export function createLan(
	d: {
		db: Db;
		host: HostDrivers;
		clock: () => number;
		netflows?: {
			recentMacs(sinceMs: number): { ip: string; mac: string; at: number }[];
		};
		machines?: {
			list(): Machine[];
			get(name: string): Promise<MachineDetail>;
		};
		onError: (what: string, error: unknown) => void;
	},
	o: LanOptions = {},
): LanParts {
	const service = new LanService({
		db: d.db,
		host: d.host.lan,
		clock: d.clock,
		setTimer: o.setTimer,
		clearTimer: o.clearTimer,
		reverse: o.reverse ?? (o.real ? (ip) => dnsReverse(ip) : async () => []),
		ping:
			o.ping ??
			(o.real
				? async (ip, timeoutMs) => ({
						ok: (await ping(ip, timeoutMs)).kind === "reply",
					})
				: async () => ({ ok: false })),
		netflows: d.netflows,
		machines: d.machines ?? { list: () => [], get: () => Promise.reject() },
		onError: d.onError,
	});
	return {
		service,
		start: () => service.start(),
		stop: () => service.stop(),
	};
}

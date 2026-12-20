import type { HostAddresses } from "@neo/host";
import type { Db } from "../db/open.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { type Network, networkOf } from "./network.js";
import { readPolicy } from "./policy.js";

/** What the access policy needs at run time: the network classifier and the LAN's network. */
export interface AccessService {
	/**
	 * The network of a request: its client address and the socket that accepted it. It judges on the policy's extra LAN ranges as last
	 * read (`reloadPolicy`, at start, every minute, and after a save), so a request costs no database read for it.
	 */
	classify(ip: string | undefined, ingress: "main" | "tunnel"): Network;
	/** The LAN's own network (`192.168.1.0/24`) as last read from the host; null until known or when there is none. */
	lanCidr(): string | null;
	/** Reads the LAN's network and the extra LAN ranges again (at start, on a gateway change, on a timer). */
	refresh(): Promise<void>;
	/** Reads the extra LAN ranges again at once (after a save; the CLI's reset is picked up by the next `refresh`). */
	reloadPolicy(): void;
	/** Audits a refused call as `access.refused <reason>`, at most once a minute per address and reason. */
	refused(reason: string, ip: string, actor?: string): void;
	/** Starts the timer; returns the function that stops it. */
	start(): () => void;
}

const REFRESH_MS = 60_000;

export function createAccessService(opts: {
	db: Db;
	clock: () => number;
	/** The host's addresses (the gateway's source of the LAN network). Absent: only loopback and link-local are the LAN. */
	addresses?: Pick<HostAddresses, "lanCidr">;
}): AccessService {
	let lanCidr: string | null = null;
	const audit = createRefusalAudit(opts.db, opts.clock, "access");
	let extraLan: string[] = [];
	const reloadPolicy = () => {
		try {
			extraLan = readPolicy(opts.db).extraLan;
		} catch {
			// Keep what was known.
		}
	};
	reloadPolicy();

	const refresh = async (): Promise<void> => {
		reloadPolicy();
		try {
			lanCidr = (await opts.addresses?.lanCidr()) ?? null;
		} catch {
			// Keep what was known: a failed read must not turn the LAN into the Internet.
		}
	};

	return {
		classify: (ip, ingress) =>
			networkOf({
				ip,
				ingress,
				lanCidr,
				extraLan,
			}),
		lanCidr: () => lanCidr,
		refresh,
		reloadPolicy,
		refused: (reason, ip, actor) => {
			try {
				audit(reason, ip, undefined, actor);
			} catch {
				// An audit that cannot be written must not turn a refusal into an error.
			}
		},
		start() {
			const timer = setInterval(() => void refresh(), REFRESH_MS);
			timer.unref();
			return () => clearInterval(timer);
		},
	};
}

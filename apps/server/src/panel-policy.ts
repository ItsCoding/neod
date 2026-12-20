import type { IncomingHttpHeaders } from "node:http";
import type { GatewayService } from "./gateway/service.js";
import { clientIpOf, type TransportMode } from "./terminal/transport.js";

/**
 * Who may talk to the panel (S7, S8): the origins a mutation or an upgrade may come from, the Host names neo answers
 * to (DNS rebinding), the transport mode, and the client address behind the gateway. Everything is evaluated on every
 * call, so a change of the gateway names, of the lock or of a registered source takes effect without a restart.
 */
export interface PanelPolicy {
	/** Exact origins. Locked to the gateway: only the loopback origins and the https ones. */
	allowedOrigins(): string[];
	/** Whether neo answers a request whose `Host` is this (S8). */
	hostAllowed(host: string | undefined): boolean;
	/** `gateway` once the panel is locked to loopback, else `interim`. */
	transportMode(): TransportMode;
	/** The address for rate limits and the audit (see `clientIpOf`). */
	clientIp(
		req: {
			headers: IncomingHttpHeaders;
			socket: { remoteAddress?: string | undefined };
		},
		peer?: string,
	): string;
}

/** An https origin of a name (no path, no wildcard), the only shape a registered source may add. */
const HTTPS_ORIGIN =
	/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

// ponytail: one set for the process (one app per process in production); phase 3's tests unregister what they add.
const sources = new Set<() => string[]>();

/**
 * Adds origins (and with them Host names) the panel answers on, for example phase 3's published panel hostname. Only
 * exact https origins count; anything else a source returns is dropped. Returns the function that removes the source.
 */
export function registerOriginSource(source: () => string[]): () => void {
	sources.add(source);
	return () => void sources.delete(source);
}

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const isLoopbackOrigin = (origin: string, port: number) =>
	origin === `http://127.0.0.1:${port}` ||
	origin === `http://localhost:${port}`;

export function createPanelPolicy(opts: {
	/** `NEO_ORIGINS`. */
	origins: readonly string[];
	port: number;
	gateway: () => GatewayService | undefined;
}): PanelPolicy {
	const mode = (): TransportMode =>
		opts.gateway()?.locked() ? "gateway" : "interim";

	const allowedOrigins = (): string[] => {
		const gateway = opts.gateway();
		const locked = gateway?.locked() ?? false;
		const out = new Set<string>(
			locked
				? opts.origins.filter((o) => isLoopbackOrigin(o, opts.port))
				: opts.origins,
		);
		if (locked) {
			out.add(`http://127.0.0.1:${opts.port}`);
			out.add(`http://localhost:${opts.port}`);
		}
		const panel = gateway?.panelOrigin();
		if (panel) out.add(panel);
		for (const source of sources) {
			let extra: string[] = [];
			try {
				extra = source();
			} catch {
				// A source that throws adds nothing.
			}
			for (const origin of extra)
				if (HTTPS_ORIGIN.test(origin)) out.add(origin);
		}
		return [...out];
	};

	const hostAllowed = (header: string | undefined): boolean => {
		if (typeof header !== "string") return false;
		const host = header.trim().toLowerCase();
		if (!/^[a-z0-9.[\]:-]{1,260}$/.test(host)) return false;
		// Loopback names are answered on any port, so a page loads behind `ssh -L 9000:127.0.0.1:8080`. Signing in and
		// every change still need the Origin to match neo's own port (`isAllowedOrigin`: another local port could be
		// any program on the owner's computer), so the documented tunnel uses the same number on both sides.
		const hostname = host.startsWith("[")
			? host.slice(0, host.indexOf("]") + 1)
			: host.split(":")[0];
		if (hostname !== undefined && LOOPBACK_NAMES.has(hostname)) return true;
		for (const origin of allowedOrigins()) {
			let url: URL;
			try {
				url = new URL(origin);
			} catch {
				continue;
			}
			if (host === url.host) return true;
			if (
				url.port === "" &&
				host === `${url.hostname}:${url.protocol === "https:" ? 443 : 80}`
			)
				return true;
		}
		return false;
	};

	return {
		allowedOrigins,
		hostAllowed,
		transportMode: mode,
		clientIp(req, peer) {
			const address = peer ?? req.socket.remoteAddress;
			const trust = (opts.gateway()?.names() ?? null) !== null;
			return clientIpOf(address, req.headers["x-forwarded-for"], trust);
		},
	};
}

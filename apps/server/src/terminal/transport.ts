import { isIP, isIPv4 } from "node:net";

/** Pause the PTY when the socket has this much unsent data, resume at the low mark. */
export const HIGH_WATER = 1024 * 1024;
export const LOW_WATER = 256 * 1024;
/** Largest WebSocket frame, both ways. */
export const MAX_FRAME = 1024 * 1024;

const POLL_MS = 25;

const unmap = (address: string) => address.replace(/^::ffff:/i, "");

export const isLoopback = (address: string) =>
	address === "::1" || (isIPv4(address) && address.startsWith("127."));

// 100.64.0.0/10 (carrier-grade NAT, which Tailscale uses) and Tailscale's IPv6 range fd7a:115c:a1e0::/48.
function isTailscale(address: string): boolean {
	if (isIPv4(address)) {
		const [a, b] = address.split(".").map(Number);
		return a === 100 && b !== undefined && b >= 64 && b <= 127;
	}
	return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

/**
 * `interim`: the panel still answers on its plain-HTTP address (and so may be reached from the LAN): a shell is
 * reachable over loopback, Tailscale or HTTPS only. `gateway`: the panel is locked to the gateway (neo listens on
 * 127.0.0.1 only, see `network.gateway.lock`): every legitimate request comes from Caddy or through `ssh -L`.
 */
export type TransportMode = "interim" | "gateway";

/** The address Node reports for an IPv4 peer on a dual-stack socket (`::ffff:127.0.0.1`) is the IPv4 address. */
export const unmapAddress = unmap;

/**
 * True when an `X-Neo-Listener` value names the tunnel listener, in any spelling: any case, surrounding whitespace, a
 * repeated header (Node joins those with commas, or hands over an array), or a list that holds it. Phase 3's tunnel
 * gate relies on this for every request, so it errs on the side of "tunnel".
 */
export function isTunnelListener(
	listener: string | string[] | undefined,
): boolean {
	if (listener === undefined) return false;
	if (typeof listener !== "string") return true;
	return listener
		.split(",")
		.some((part) => part.trim().toLowerCase() === "tunnel");
}

/**
 * The transport rule of the terminal and the VM console (S7). `peer` is the address of the TCP peer, never a forwarded
 * header; `forwardedProto` and `listener` are the request's `X-Forwarded-Proto` and `X-Neo-Listener`, which Caddy sets
 * itself on every proxied request (client values are replaced) and which count for nothing from any other peer.
 *
 * - `ingress` is the socket that accepted the request, never a header: `main` (neo's own port, the default) or `tunnel`
 *   (the tunnel ingress listener, 3.12). On `main` a request that says it came through the tunnel listener is refused in
 *   every mode. On `tunnel` a request is allowed only when the peer is loopback (Caddy), `X-Neo-Listener` says exactly
 *   `tunnel`, and the Access gate verified this very request (`gatePassed`): Cloudflare Access has then logged the
 *   owner in, and neo's own session, CSRF token, Origin list and the live-session check still apply after this.
 * - `interim`: loopback, Tailscale, or loopback with `X-Forwarded-Proto: https`. A loopback peer that says anything
 *   else is a proxy handing us a plain-HTTP client, and is refused.
 * - `gateway`: a loopback peer only (Tailscale peers cannot even connect), and either no forwarding header at all
 *   (`ssh -L`) or both of them from Caddy's internal listener: `https` and `internal`.
 */
export function transportAllowed(input: {
	peer: string | undefined;
	forwardedProto?: string | string[] | undefined;
	listener?: string | string[] | undefined;
	mode: TransportMode;
	ingress?: "main" | "tunnel";
	gatePassed?: boolean;
}): boolean {
	const { peer, forwardedProto, listener, mode } = input;
	if (!peer) return false;
	if (input.ingress === "tunnel")
		return (
			input.gatePassed === true &&
			isLoopback(unmap(peer)) &&
			listener === "tunnel"
		);
	if (isTunnelListener(listener)) return false;
	const address = unmap(peer);
	if (mode === "gateway") {
		if (!isLoopback(address)) return false;
		if (forwardedProto === undefined && listener === undefined) return true;
		if (typeof forwardedProto !== "string" || typeof listener !== "string")
			return false;
		return (
			listener === "internal" &&
			forwardedProto
				.split(",")
				.every((part) => part.trim().toLowerCase() === "https")
		);
	}
	if (isTailscale(address)) return true;
	if (!isLoopback(address)) return false;
	if (forwardedProto === undefined) return true;
	if (typeof forwardedProto !== "string") return false;
	return forwardedProto
		.split(",")
		.every((part) => part.trim().toLowerCase() === "https");
}

/**
 * The client address for rate limits and the audit log. From a loopback peer while the gateway is configured, Caddy's
 * `X-Forwarded-For` (exactly one address, which Caddy wrote itself from the connection) is the client; from any other
 * peer, or when the header is not exactly one address, it is the peer. Without this every client behind Caddy would be
 * 127.0.0.1 and one wrong password would lock everybody out.
 */
export function clientIpOf(
	peer: string | undefined,
	xForwardedFor: string | string[] | undefined,
	trustGateway: boolean,
): string {
	const direct = peer ? unmap(peer) : "unknown";
	if (!trustGateway || !peer || !isLoopback(unmap(peer))) return direct;
	if (typeof xForwardedFor !== "string") return direct;
	const candidate = xForwardedFor.trim();
	return isIP(candidate) !== 0 ? unmap(candidate) : direct;
}

export interface OutputSocket {
	readonly bufferedAmount: number;
	send(
		data: Uint8Array,
		options: { binary: true },
		cb: (error?: Error) => void,
	): void;
}

export interface Pausable {
	pause(): void;
	resume(): void;
}

/**
 * PTY output to a socket with backpressure: when more than 1 MiB waits in the socket, the PTY is paused (ssh then
 * stops reading, tmux blocks, nothing piles up in this process); it is resumed once the socket is down to 256 KiB.
 * A socket has no "drained" event, so a paused pump also polls.
 */
export function createOutputPump(socket: OutputSocket, source: Pausable) {
	let paused = false;
	let stopped = false;
	let poll: ReturnType<typeof setInterval> | undefined;

	const check = () => {
		if (stopped) return;
		if (!paused && socket.bufferedAmount > HIGH_WATER) {
			paused = true;
			source.pause();
			poll = setInterval(check, POLL_MS);
			poll.unref();
		} else if (paused && socket.bufferedAmount <= LOW_WATER) {
			paused = false;
			clearInterval(poll);
			poll = undefined;
			source.resume();
		}
	};

	return {
		push(chunk: Uint8Array): void {
			if (stopped) return;
			socket.send(chunk, { binary: true }, check);
			check();
		},
		stop(): void {
			stopped = true;
			clearInterval(poll);
			poll = undefined;
		},
	};
}

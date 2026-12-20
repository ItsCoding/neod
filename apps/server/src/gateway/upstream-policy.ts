import {
	isUnixUpstream,
	NeoError,
	type RouteOwner,
	type RouteUpstream,
	VSCODE,
	VSCODE_SOCKET_NAME,
} from "@neo/shared";

/** One check of an upstream (and whose route it is, when known); throws a NeoError INVALID to refuse. */
export type UpstreamCheck = (
	upstream: RouteUpstream,
	owner?: RouteOwner,
) => void;

const octets = (ip: string): [number, number, number, number] => {
	const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
	return [a, b, c, d];
};

/**
 * The checks that hold for every kind of route (the contract of phase 3): an upstream may not be loopback, `0.0.0.0/8`,
 * link-local, multicast or reserved/broadcast, the CGNAT range of Tailscale (`100.64.0.0/10`), or one of this host's own
 * addresses. A route to one of those would let a name reach neo itself (the panel's port, the admin API) or a service on
 * the host that was never meant to be published.
 */
export function defaultUpstreamPolicy(
	ownAddresses: () => readonly string[],
): UpstreamCheck {
	return (given) => {
		const refuse = (why: string): never => {
			throw new NeoError("INVALID", `That address cannot be published: ${why}`);
		};
		// A unix socket is the VS Code route's alone (`vscodeUpstreamCheck`); no other kind of route may name one.
		if (isUnixUpstream(given)) return refuse("a unix socket is not an address");
		const upstream = given;
		const [a, b] = octets(upstream.host);
		if (a === 127) refuse("it is a loopback address");
		if (a === 0) refuse("it is not a host address (0.0.0.0/8)");
		if (a === 169 && b === 254) refuse("it is a link-local address");
		if (a >= 224 && a <= 239) refuse("it is a multicast address");
		if (a >= 240) refuse("it is a reserved or broadcast address");
		if (a === 100 && b >= 64 && b <= 127)
			refuse("it is in the Tailscale range (100.64.0.0/10)");
		if (ownAddresses().includes(upstream.host))
			refuse("it is an address of this host");
	};
}

/**
 * The checks per kind of owner. The default policy always runs first. Every check registered for a kind runs after it,
 * and any of them refusing refuses the route: registering is additive, so phase 3 adds its neo-proxy rules to
 * "machine" without replacing the private-IPv4 check of the machine web address (2b.5).
 */
/**
 * The one route that points at a unix socket: the web VS Code (code-server on the host or on a machine, reached by neo's
 * own ssh forward to a socket that only neo and the gateway's account can open). So the default policy (which wants an
 * address) does not run for owner kind `vscode`; this check runs instead and is exact: the socket is
 * `<dir>/<owner id>.sock` of the reserved directory, plain http. A TCP address, any other path (the panel's, the admin
 * socket, a stack's) or another owner's socket is refused, which keeps every other local service out of reach of this kind.
 * Without an owner (a route not yet known) any name of the reserved directory passes.
 */
export function vscodeUpstreamCheck(socketDir: string): UpstreamCheck {
	return (upstream, owner) => {
		const name = (id: string) => `${socketDir}/${id}.sock`;
		const ok =
			isUnixUpstream(upstream) &&
			upstream.scheme === "http" &&
			(owner?.kind === "vscode"
				? upstream.path === name(owner.id)
				: owner === undefined &&
					upstream.path.startsWith(`${socketDir}/`) &&
					VSCODE_SOCKET_NAME.test(upstream.path.slice(socketDir.length + 1)));
		if (!ok)
			throw new NeoError(
				"INVALID",
				"A VS Code server is served from its own socket in neod's reserved directory, over http only",
			);
	};
}

export class UpstreamPolicies {
	private readonly byKind = new Map<RouteOwner["kind"], Set<UpstreamCheck>>();
	private readonly vscode: UpstreamCheck;

	constructor(
		private readonly base: UpstreamCheck,
		vscodeSocketDir: string = VSCODE.SOCKET_DIR,
	) {
		this.vscode = vscodeUpstreamCheck(vscodeSocketDir);
	}

	register(kind: RouteOwner["kind"], check: UpstreamCheck): () => void {
		const checks = this.byKind.get(kind) ?? new Set<UpstreamCheck>();
		// a Set of wrappers: the same function registered twice stays two checks, and each one unregisters only itself
		const entry: UpstreamCheck = (u, owner) => check(u, owner);
		checks.add(entry);
		this.byKind.set(kind, checks);
		return () => {
			checks.delete(entry);
		};
	}

	check(
		kind: RouteOwner["kind"],
		upstream: RouteUpstream,
		owner?: RouteOwner,
	): void {
		if (kind === "vscode") this.vscode(upstream, owner);
		else this.base(upstream);
		for (const check of this.byKind.get(kind) ?? []) check(upstream, owner);
	}
}

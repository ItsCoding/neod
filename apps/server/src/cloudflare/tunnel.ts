import { createHash } from "node:crypto";
import { NeoError } from "@neo/shared";
import { type CloudflareClient, pathId } from "./client.js";
import type { Guard } from "./guard.js";

// The Cloudflare Tunnel, remote-managed (`config_src: "cloudflare"`): neo creates it through the API, keeps its ingress
// list as the whole truth (the list comes from the database, never merged with what is there), and never runs
// `cloudflared tunnel login`. Every service in the list is Caddy's loopback `tunnel` server.
// (hashing and drift detection kept; the merge with foreign entries is gone: this tunnel is neo's alone).

export interface IngressEntry {
	hostname?: string;
	service: string;
}

export const CATCH_ALL: IngressEntry = { service: "http_status:404" };

export interface TunnelDeps {
	client: CloudflareClient;
	guard: Guard;
	accountId: string;
}

interface TunnelInfo {
	id: string;
	name: string;
	status?: string;
	config_src?: string;
}

export const tunnelService = (port: number) => `http://127.0.0.1:${port}`;

/** The tunnel with this name, created (remote-managed) when there is none. Its token is read separately. */
export async function ensureTunnel(
	d: TunnelDeps,
	name: string,
): Promise<{ id: string; created: boolean }> {
	d.guard.assertAccount(d.accountId);
	const account = pathId(d.accountId);
	const found = await d.client.call<TunnelInfo[]>(
		"GET",
		`/accounts/${account}/cfd_tunnel`,
		{ query: { name, is_deleted: "false" } },
	);
	const same = found.find((t) => t.name === name);
	if (same) {
		// A tunnel whose configuration lives in a local file cannot be steered through the API.
		if (same.config_src !== undefined && same.config_src !== "cloudflare")
			throw new NeoError(
				"CONFLICT",
				`A tunnel named ${name} exists but is not remote-managed: choose another name`,
			);
		return { id: same.id, created: false };
	}
	const created = await d.client.call<TunnelInfo>(
		"POST",
		`/accounts/${account}/cfd_tunnel`,
		{ body: { name, config_src: "cloudflare" } },
	);
	return { id: created.id, created: true };
}

/** The token cloudflared runs with. It leaves this function only to be sealed and written to the 0600 file. */
export async function tunnelToken(d: TunnelDeps, id: string): Promise<string> {
	d.guard.assertAccount(d.accountId);
	d.guard.assertTunnel(id);
	const token = await d.client.call<string>(
		"GET",
		`/accounts/${pathId(d.accountId)}/cfd_tunnel/${pathId(id)}/token`,
	);
	if (typeof token !== "string" || token.length < 20)
		throw new NeoError(
			"UNAVAILABLE",
			"Cloudflare did not return a tunnel token",
		);
	return token;
}

/** The comparable form: the order matters (cloudflared matches first to last), nothing else is compared. */
export function canonicalIngress(
	entries: readonly IngressEntry[],
): IngressEntry[] {
	return entries.map((e) =>
		e.hostname === undefined
			? { service: e.service }
			: { hostname: e.hostname.toLowerCase(), service: e.service },
	);
}

export function hashIngress(entries: readonly IngressEntry[]): string {
	return createHash("sha256")
		.update(JSON.stringify(canonicalIngress(entries)))
		.digest("hex");
}

/** The ingress neo wants: its hostnames (sorted, so the list is stable), each to Caddy's tunnel server, then the catch-all. */
export function desiredIngress(
	hostnames: readonly string[],
	caddyPort: number,
): IngressEntry[] {
	const service = tunnelService(caddyPort);
	return [
		...[...new Set(hostnames.map((h) => h.toLowerCase()))]
			.sort()
			.map((hostname) => ({ hostname, service })),
		CATCH_ALL,
	];
}

export async function getIngress(
	d: TunnelDeps,
	id: string,
): Promise<IngressEntry[]> {
	d.guard.assertAccount(d.accountId);
	d.guard.assertTunnel(id);
	const config = await d.client.call<{
		config?: { ingress?: IngressEntry[] } | null;
	}>(
		"GET",
		`/accounts/${pathId(d.accountId)}/cfd_tunnel/${pathId(id)}/configurations`,
	);
	return config?.config?.ingress ?? [];
}

/** Puts the whole list, reads it back and compares. Returns the hash neo now expects. */
export async function putIngress(
	d: TunnelDeps,
	id: string,
	hostnames: readonly string[],
	caddyPort: number,
): Promise<string> {
	d.guard.assertAccount(d.accountId);
	d.guard.assertTunnel(id);
	for (const hostname of hostnames) d.guard.assertPublicName(hostname);
	const desired = desiredIngress(hostnames, caddyPort);
	await d.client.call(
		"PUT",
		`/accounts/${pathId(d.accountId)}/cfd_tunnel/${pathId(id)}/configurations`,
		{ body: { config: { ingress: desired } } },
	);
	const back = await getIngress(d, id);
	if (hashIngress(back) !== hashIngress(desired))
		throw new NeoError(
			"UNAVAILABLE",
			"Cloudflare's tunnel configuration does not match what neod sent",
		);
	return hashIngress(desired);
}

export interface Drift {
	drifted: boolean;
	missing: string[];
	unexpected: string[];
}

/** Drift = the remote list is not the one neo expects. Anything not in neo's list is "unexpected" and is replaced. */
export function detectDrift(
	current: readonly IngressEntry[],
	expectedHash: string | null,
	owned: readonly string[],
): Drift {
	const present = new Set(
		current.flatMap((e) => (e.hostname ? [e.hostname.toLowerCase()] : [])),
	);
	const want = new Set(owned.map((h) => h.toLowerCase()));
	return {
		drifted: expectedHash === null || hashIngress(current) !== expectedHash,
		missing: [...want].filter((h) => !present.has(h)).sort(),
		unexpected: [...present].filter((h) => !want.has(h)).sort(),
	};
}

export interface TunnelConnections {
	state: "healthy" | "degraded" | "down" | "inactive";
	connections: number;
	version: string | null;
	since: number | null;
}

export async function connections(
	d: TunnelDeps,
	id: string,
): Promise<TunnelConnections> {
	d.guard.assertAccount(d.accountId);
	d.guard.assertTunnel(id);
	const account = pathId(d.accountId);
	const info = await d.client.call<TunnelInfo>(
		"GET",
		`/accounts/${account}/cfd_tunnel/${pathId(id)}`,
	);
	const clients = await d.client.call<
		Array<{
			version?: string;
			run_at?: string;
			conns?: unknown[];
		}>
	>("GET", `/accounts/${account}/cfd_tunnel/${pathId(id)}/connections`);
	const count = (clients ?? []).reduce((n, c) => n + (c.conns?.length ?? 0), 0);
	const first = clients?.[0];
	const since = first?.run_at ? Date.parse(first.run_at) : Number.NaN;
	// Cloudflare's own word wins; without one, a single connection is degraded (cloudflared opens four).
	const state: TunnelConnections["state"] =
		count === 0
			? info?.status === "down"
				? "down"
				: "inactive"
			: info?.status === "healthy" || info?.status === "degraded"
				? info.status
				: count >= 2
					? "healthy"
					: "degraded";
	return {
		state,
		connections: count,
		version: first?.version ?? null,
		since: Number.isFinite(since) ? since : null,
	};
}

export async function deleteTunnel(d: TunnelDeps, id: string): Promise<void> {
	d.guard.assertAccount(d.accountId);
	d.guard.assertTunnel(id);
	await d.client.call(
		"DELETE",
		`/accounts/${pathId(d.accountId)}/cfd_tunnel/${pathId(id)}`,
	);
}

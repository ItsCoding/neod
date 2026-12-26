import {
	ApplyResult,
	checkAdvertiseRoutes,
	DnsLanUpdateInput,
	DnsMode,
	DnsPublicWildcardInput,
	DnsSetEnabledInput,
	DnsStatus,
	GatewayCheckTokenInput,
	GatewayConfigureInput,
	GatewayStatus,
	GuideStep,
	type LocalNetwork,
	NeoError,
	RouterGuideInput,
	RouterKind,
	routeProblem,
	TailscaleSetRoutesInput,
	TailscaleStatus,
	VerifyResult,
	withRouteOverlaps,
} from "@neo/shared";
import { z } from "zod";
import { mayReadSecrets } from "../access/enforce.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { routerGuide } from "../dns/router-guide.js";
import { readDnsSettings } from "../dns/service.js";
import type { GatewayService } from "../gateway/service.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import { authedProcedure, router, sessionActive } from "../trpc.js";
import { assistantAccessRouter } from "./assistant-access.js";
import { signInRouter } from "./network-sign-in.js";
import { Ok } from "./stub.js";

/** The gateway service, or UNAVAILABLE when the feature `gateway` is off. */
export function gatewayOf(ctx: Context): GatewayService {
	if (!ctx.deps.config.features.includes("gateway"))
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
	const gateway = ctx.services.gateway;
	if (!gateway) throw new NeoError("UNAVAILABLE", "The gateway is not enabled");
	return gateway;
}

/** The DNS service, or UNAVAILABLE when the feature `gateway` is off. */
function dnsOf(ctx: Context) {
	gatewayOf(ctx);
	const dns = ctx.services.dns;
	if (!dns) throw new NeoError("UNAVAILABLE", "The private DNS is not enabled");
	return dns;
}

/** The DNS service for LAN mode: needs the feature `gateway.lan-dns` besides `gateway`. */
function lanDnsOf(ctx: Context) {
	const dns = dnsOf(ctx);
	if (!ctx.deps.config.features.includes("gateway.lan-dns"))
		throw new NeoError("UNAVAILABLE", "LAN mode is not enabled");
	return dns;
}

/** The names cannot change or go while the public wildcard exists: its record would stay behind at Cloudflare. */
function assertWildcardOff(ctx: Context): void {
	if (ctx.services.dns && readDnsSettings(ctx.deps.db).lan.publicWildcard)
		throw new NeoError(
			"CONFLICT",
			"Turn the public wildcard off first: its record belongs to the current names",
		);
}

/**
 * The networks of this host that a subnet route of a peer can overlap: the LAN, the other interfaces (br0, virbr0,
 * docker0 ...) and neo's Docker pools (the stack address plan; the defaults of the installer when not set).
 */
async function localNetworksOf(ctx: Context): Promise<LocalNetwork[]> {
	const { addresses } = ctx.deps.host;
	const lan = await addresses.lanCidr();
	const out: LocalNetwork[] = [];
	if (lan) out.push({ label: `LAN ${lan}`, cidr: lan });
	for (const net of await addresses.localNetworks())
		if (net.cidr !== lan)
			out.push({ label: `${net.name} ${net.cidr}`, cidr: net.cidr });
	const stacks = ctx.deps.stacks;
	const pools: Array<[string, string]> = [
		["Docker pool", stacks?.dockerPool ?? "172.20.0.0/14"],
		["Docker proxy network", stacks?.proxySubnet ?? "172.30.0.0/16"],
		["Docker LAN network", stacks?.lanSubnet ?? "172.29.0.0/16"],
	];
	for (const [label, cidr] of pools)
		out.push({ label: `${label} ${cidr}`, cidr });
	return out;
}

function tailscaleFeature(ctx: Context): void {
	if (!ctx.deps.config.features.includes("settings.network"))
		throw new NeoError("UNAVAILABLE", "This feature is not enabled");
}

/**
 * The host's Tailscale status with what only the server knows: the overlaps of the peers' routes with the local networks,
 * the LAN network, and the problem of each route this NUC advertises (the rules of `routeProblem`).
 */
async function tailscaleStatusOf(ctx: Context): Promise<TailscaleStatus> {
	let status = await ctx.deps.host.tailscale.status();
	if (status.advertisedByPeers.length > 0)
		status = withRouteOverlaps(status, await localNetworksOf(ctx));
	if (status.backend !== "running") return status;
	const lan = await ctx.deps.host.addresses.lanCidr();
	return {
		...status,
		lanCidr: lan,
		advertised: status.advertised.map((route) => ({
			...route,
			problem: routeProblem(route.cidr, lan),
		})),
	};
}

/** Whether two lists of routes hold the same entries (order and duplicates do not matter). */
function sameRoutes(a: string[], b: string[]): boolean {
	const left = [...new Set(a)].sort();
	const right = [...new Set(b)].sort();
	return left.length === right.length && left.every((r, i) => r === right[i]);
}

/** One audit row per change. Names and results only: never the token. */
function audit(ctx: Context, action: string, target?: string): void {
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
	});
}

const LOCK_EXIT_DELAY_MS = 500;

export const networkRouter = router({
	dns: router({
		status: authedProcedure
			.output(DnsStatus)
			.query(({ ctx }) => dnsOf(ctx).status()),

		setEnabled: authedProcedure
			.input(DnsSetEnabledInput)
			.output(DnsStatus)
			.mutation(async ({ ctx, input }) => {
				const dns = input.mode === "lan" ? lanDnsOf(ctx) : dnsOf(ctx);
				const status = await dns.setEnabled(input.mode, input.enabled);
				audit(ctx, input.enabled ? "dns.enable" : "dns.disable", input.mode);
				return status;
			}),

		/** Asks DNS servers (the instance, the tailnet's resolver, one public resolver); changes nothing. */
		verify: authedProcedure
			.input(z.strictObject({ mode: DnsMode }))
			.output(VerifyResult)
			.mutation(({ ctx, input }) =>
				(input.mode === "lan" ? lanDnsOf(ctx) : dnsOf(ctx)).verify(input.mode),
			),

		lan: router({
			/** The upstream resolvers of the LAN instance (empty = the host's own). */
			update: authedProcedure
				.input(DnsLanUpdateInput)
				.output(DnsStatus)
				.mutation(async ({ ctx, input }) => {
					const status = await lanDnsOf(ctx).updateLan(input.upstreams);
					audit(ctx, "dns.lan.update", `${input.upstreams.length} upstreams`);
					return status;
				}),
		}),

		publicWildcard: router({
			/** The one public record `*.<zone>` -> LAN address (non-proxied), and the LAN instance off while it exists. */
			set: authedProcedure
				.input(DnsPublicWildcardInput)
				.output(DnsStatus)
				.mutation(async ({ ctx, input }) => {
					const status = await lanDnsOf(ctx).setPublicWildcard(input.enabled);
					audit(
						ctx,
						input.enabled ? "dns.wildcard.enable" : "dns.wildcard.disable",
					);
					return status;
				}),
		}),

		/** The router guide filled with this host's zone, LAN address and router. Text only. */
		routerGuide: authedProcedure
			.input(RouterGuideInput)
			.output(z.strictObject({ kind: RouterKind, steps: z.array(GuideStep) }))
			.query(async ({ ctx, input }) => {
				const { zone, lanIp, routerIp } = await lanDnsOf(ctx).guideContext();
				if (!zone)
					throw new NeoError("CONFLICT", "Set up the gateway (names) first");
				if (!lanIp)
					throw new NeoError("CONFLICT", "This host has no LAN address");
				return {
					kind: input.kind,
					steps: routerGuide(input.kind, { zone, lanIp, routerIp }),
				};
			}),
	}),

	tailscale: router({
		/** Read-only: logged out and stopped are answers. neo never logs in or changes the tailnet. */
		status: authedProcedure.output(TailscaleStatus).query(async ({ ctx }) => {
			tailscaleFeature(ctx);
			const status = await tailscaleStatusOf(ctx);
			// the login link joins this host to the account of whoever follows it
			return mayReadSecrets(ctx, "publishing")
				? status
				: { ...status, authUrl: null };
		}),

		/**
		 * The one change neo makes to Tailscale: the whole list of routes this NUC advertises (an empty list clears it). The
		 * list is normalised and must lie inside the LAN; the root helper checks again (RFC 1918 only) and runs
		 * `tailscale set --advertise-routes`, which replaces the whole list. So the host's list is read fresh first and the
		 * save is refused (nothing is changed) while that list is unknown, while it holds an entry neo does not manage
		 * (IPv6, 4via6, unreadable) or an exit node's default route, and when it is not the list the client saw
		 * (`previous`).
		 */
		setRoutes: authedProcedure
			.input(TailscaleSetRoutesInput)
			.output(TailscaleStatus)
			.mutation(async ({ ctx, input }) => {
				tailscaleFeature(ctx);
				const current = await ctx.deps.host.tailscale.status();
				if (current.backend !== "running")
					throw new NeoError(
						"UNAVAILABLE",
						"Tailscale is not running; nothing was changed",
					);
				if (!current.advertisedKnown)
					throw new NeoError(
						"UNAVAILABLE",
						"The routes Tailscale advertises could not be read; nothing was changed",
					);
				if (current.advertisedExitNode)
					throw new NeoError(
						"INVALID",
						"This NUC is set up as an exit node. neod does not change routes then; use `tailscale set` on the NUC",
					);
				if (current.advertisedOther.length > 0)
					throw new NeoError(
						"INVALID",
						`Tailscale also advertises ${current.advertisedOther.slice(0, 3).join(", ")}${current.advertisedOther.length > 3 ? ` and ${current.advertisedOther.length - 3} more` : ""}, which neod does not manage; change that with \`tailscale set\` on the NUC first`,
					);
				const lan = await ctx.deps.host.addresses.lanCidr();
				const checked = checkAdvertiseRoutes(input.routes, lan);
				if (!checked.ok) throw new NeoError("INVALID", checked.reason);
				if (
					!sameRoutes(
						input.previous,
						current.advertised.map((r) => r.cidr),
					)
				)
					throw new NeoError(
						"CONFLICT",
						"The routes changed meanwhile; look again",
					);
				await ctx.deps.host.helper.call("tailscale.routes.set", {
					routes: checked.routes,
				});
				audit(
					ctx,
					"network.tailscale.routes",
					checked.routes.join(",") || "none",
				);
				return tailscaleStatusOf(ctx);
			}),
	}),

	gateway: router({
		route: signInRouter,
		assistant: assistantAccessRouter,

		status: authedProcedure
			.output(GatewayStatus)
			.query(({ ctx }) => gatewayOf(ctx).status()),

		/** A snapshot first, then one message per change, so a reconnect resyncs. */
		watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
			const gateway = gatewayOf(ctx);
			const queue: GatewayStatus[] = [];
			let wake = () => {};
			const unsubscribe = gateway.onChange((status) => {
				queue.push(status);
				wake();
			});
			signal?.addEventListener("abort", () => wake());
			try {
				queue.push(await gateway.status());
				while (!signal?.aborted) {
					const status = queue.shift();
					if (status) {
						// The context was built when the socket opened: a revoked session must not keep receiving.
						if (!sessionActive(ctx, ctx.session))
							throw new NeoError("UNAUTHENTICATED", "Sign in first");
						yield status;
						continue;
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			} finally {
				unsubscribe();
			}
		}),

		/** Verifies a token against Cloudflare without saving it. */
		checkToken: authedProcedure
			.input(GatewayCheckTokenInput)
			.output(z.object({ zone: z.string() }))
			.mutation(({ ctx, input }) => gatewayOf(ctx).checkToken(input)),

		configure: authedProcedure
			.input(GatewayConfigureInput)
			.output(GatewayStatus)
			.mutation(async ({ ctx, input }) => {
				const current = gatewayOf(ctx).names();
				if (
					current &&
					(current.base !== input.names.base || current.sub !== input.names.sub)
				)
					assertWildcardOff(ctx);
				const status = await gatewayOf(ctx).configure(input);
				audit(
					ctx,
					"gateway.configure",
					`${input.names.sub}.${input.names.base}`,
				);
				return status;
			}),

		// Not `apply`: tRPC reserves that word (it is a Function method) in a router.
		applyNow: authedProcedure
			.output(ApplyResult)
			.mutation(({ ctx }) => gatewayOf(ctx).apply()),

		renew: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
			await gatewayOf(ctx).renew();
			audit(ctx, "gateway.renew");
			return { ok: true as const };
		}),

		/**
		 * Closes the plain-HTTP address: the setting is written, the answer goes out, then neo exits with 75 and systemd
		 * starts it again bound to 127.0.0.1. Accepted only from a call that itself came through the gateway over https
		 * with a valid certificate, so the owner cannot lock themselves out of an address that does not work.
		 */
		lock: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
			const gateway = gatewayOf(ctx);
			const panel = gateway.panelOrigin();
			const viaGateway =
				panel !== null &&
				ctx.peer !== undefined &&
				isLoopback(unmapAddress(ctx.peer)) &&
				ctx.forwardedProto === "https" &&
				ctx.listener === "internal" &&
				ctx.origin === panel;
			if (!viaGateway)
				throw new NeoError(
					"CONFLICT",
					`Open ${panel ?? "the HTTPS address"} and sign in there first`,
				);
			if ((await gateway.status()).certificate.state !== "valid")
				throw new NeoError(
					"CONFLICT",
					"The certificate is not valid yet; wait until it is, then close the plain address",
				);
			gateway.setLocked(true);
			audit(ctx, "gateway.lock");
			// After the answer: the browser gets it, then neo restarts on 127.0.0.1 and the page reconnects.
			const exit = ctx.deps.exit ?? ((code: number) => process.exit(code));
			setTimeout(() => exit(75), LOCK_EXIT_DELAY_MS).unref();
			return { ok: true as const };
		}),

		disable: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
			assertWildcardOff(ctx);
			await gatewayOf(ctx).disable();
			audit(ctx, "gateway.disable");
			return { ok: true as const };
		}),
	}),
});

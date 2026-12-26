import {
	AccessDefaultsInput,
	CloudflaredLog,
	CloudflaredLogInput,
	CloudflareStatus,
	CreateTunnelInput,
	HealthFixInput,
	HealthReport,
	HostnameRemoveInput,
	IdentityProviderList,
	NeoError,
	PanelPublishInput,
	PublicHostname,
	SetDefaultIdpsInput,
	SetDefaultIdpsResult,
	SetTokenInput,
	TunnelConfigView,
} from "@neo/shared";
import { z } from "zod";
import { auditActor, writeAudit } from "../auth/audit.js";
import { addedPeople } from "../cloudflare/more-people.js";
import type { Context } from "../context.js";
import { authedProcedure, consumeConfirmation, router } from "../trpc.js";
import { Ok } from "./stub.js";

// Settings > Cloudflare (3.11, 3.12). The management token and the panel gate need a signed-in session. The token never
// leaves the server: no procedure returns it, and `status` shows only which permissions it has.

export function cloudflareOf(ctx: Context) {
	const cloudflare = ctx.services.cloudflare;
	if (!cloudflare) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return cloudflare;
}

export const cloudflareRouter = router({
	status: authedProcedure
		.output(CloudflareStatus)
		// `stored`: what neod holds, with nothing asked of Cloudflare (the setup list asks this way)
		.input(z.strictObject({ stored: z.boolean() }).optional())
		.query(({ ctx, input }) => cloudflareOf(ctx).status(input)),

	setToken: authedProcedure
		.input(SetTokenInput)
		.output(CloudflareStatus)
		.mutation(({ ctx, input }) => cloudflareOf(ctx).setToken(input.token)),

	removeToken: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
		await cloudflareOf(ctx).removeToken();
		return { ok: true as const };
	}),

	// Creating the tunnel and changing who may pass the default Access policy are changes to what the internet can reach.
	createTunnel: authedProcedure
		.input(CreateTunnelInput)
		.output(CloudflareStatus)
		.mutation(({ ctx, input }) => cloudflareOf(ctx).createTunnel(input.name)),

	// Asks Cloudflare again which permissions the stored token has (no new token is needed).
	recheck: authedProcedure
		.output(CloudflareStatus)
		.mutation(async ({ ctx }) => {
			const cloudflare = cloudflareOf(ctx);
			await cloudflare.checkHealth();
			return cloudflare.status();
		}),

	// Brings the ingress, DNS records and Access applications back to what neo holds (what the 5-minute loop does).
	reconcile: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
		await cloudflareOf(ctx).reconcile();
		return { ok: true as const };
	}),

	// The health report (what neo finds out of line in Cloudflare). `get` is the last report; `check` asks Cloudflare again
	// (reads only, nothing is changed); `fix` does one of the safe repairs a finding offers, on what neo created itself.
	health: router({
		get: authedProcedure
			.output(HealthReport.nullable())
			.query(({ ctx }) => cloudflareOf(ctx).healthReport()),

		check: authedProcedure
			.output(HealthReport.nullable())
			.mutation(({ ctx }) => cloudflareOf(ctx).recheckHealth()),

		fix: authedProcedure
			.input(HealthFixInput)
			.output(HealthReport.nullable())
			.mutation(({ ctx, input }) => {
				// Repairing an Access application changes who may pass for a name: it needs a signed-in session, like the Access settings
				// (re-syncing the ingress and re-running one name's sync only restore neo's own records).
				return cloudflareOf(ctx).fix(input);
			}),
	}),

	restartTunnel: authedProcedure.output(Ok).mutation(async ({ ctx }) => {
		await cloudflareOf(ctx).restartTunnel();
		return { ok: true as const };
	}),

	logs: authedProcedure
		.input(CloudflaredLogInput)
		.output(CloudflaredLog)
		.query(async ({ ctx, input }) => ({
			lines: await cloudflareOf(ctx).logs(input.lines),
		})),

	accessDefaults: authedProcedure
		.input(AccessDefaultsInput)
		.output(CloudflareStatus)
		.mutation(({ ctx, input }) => cloudflareOf(ctx).accessDefaults(input)),

	// The login methods (identity providers) of the Zero Trust account. `providers` asks Cloudflare every time; saving the
	// default list changes who can sign in to every name that follows it, so it needs a signed-in session.
	access: router({
		providers: authedProcedure
			.output(IdentityProviderList)
			.query(({ ctx }) => cloudflareOf(ctx).identityProviders()),

		setDefault: authedProcedure
			.input(SetDefaultIdpsInput)
			.output(SetDefaultIdpsResult)
			.mutation(({ ctx, input }) =>
				cloudflareOf(ctx).setDefaultIdps(input.idpIds),
			),
	}),

	/** An e-mail added to the list of a panel that is published takes the password: more people get to it. */
	panel: authedProcedure
		.input(PanelPublishInput)
		.output(CloudflareStatus)
		.mutation(async ({ ctx, input }) => {
			const service = cloudflareOf(ctx);
			const now = input.enabled ? (await service.status()).panel : null;
			if (now?.enabled && addedPeople(now.emails, input.emails).length > 0)
				consumeConfirmation(ctx);
			return service.panel(input);
		}),

	// Every public name; a machine name whose machine is not found comes with `orphan: true`.
	hostnames: authedProcedure
		.output(z.array(PublicHostname))
		.query(({ ctx }) => cloudflareOf(ctx).list()),

	// Removes exactly such a name (Settings > Cloudflare): a signed-in session, because it deletes the DNS record and the Access
	// application in Cloudflare. The service refuses any other row. (Not `hostnames.removeOrphan`: `hostnames` is a query.)
	removeOrphanHostname: authedProcedure
		.input(HostnameRemoveInput)
		.output(Ok)
		.mutation(async ({ ctx, input }) => {
			const hostname = await cloudflareOf(ctx).removeOrphan(input.id);
			writeAudit(ctx.deps.db, ctx.deps.clock(), {
				...auditActor(ctx),
				action: "cloudflare.hostname.remove-orphan",
				target: hostname,
				ip: ctx.ip,
			});
			return { ok: true as const };
		}),

	config: authedProcedure
		.output(TunnelConfigView)
		.query(({ ctx }) => cloudflareOf(ctx).config()),
});

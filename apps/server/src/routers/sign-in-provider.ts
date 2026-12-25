import {
	DnsLabel,
	NeoError,
	OidcClientInput,
	PasskeyName,
	SIGNIN_ID,
} from "@neo/shared";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { createOidcClients } from "../app-login/public/clients.js";
import { createRecords } from "../app-login/public/records.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { readGatewaySettings } from "../gateway/service.js";
import { SecretStore } from "../secrets/store.js";
import {
	authedProcedure,
	criticalProcedure,
	requirePanelSession,
	router,
} from "../trpc.js";

// What the owner does with the sign-in from outside. Whatever lets somebody in asks for the password; taking away needs the
// panel's session only. An API token and an Assistant run change nothing here. An app's secret is in the one answer that
// made it.

const Id = z.string().regex(SIGNIN_ID);
const Ref = z.strictObject({ id: Id });
const Given = z.strictObject({ id: Id, person: Id });
const DONE = { ok: true } as const;
/** How long the panel has for the passkey's answer. */
const CEREMONY_MS = 5 * 60 * 1000;

/** The registration under way, one for each session of the panel. */
const ceremonies = new WeakMap<
	Db,
	Map<string, { challenge: string; until: number }>
>();

/** What the calls work with. UNAVAILABLE without the features, the gateway or its names. */
function world(ctx: Context) {
	const { db, clock, config, dataKey } = ctx.deps;
	const gateway = ctx.services.gateway;
	const names = readGatewaySettings(db).names;
	if (
		!config.features.includes("app-login") ||
		!config.features.includes("app-login.provider") ||
		!gateway ||
		!names
	)
		throw new NeoError(
			"UNAVAILABLE",
			"The sign-in from outside needs the features app-login and app-login.provider, and the gateway's names.",
		);
	const records = createRecords(db, clock);
	const owner = () => {
		const row = db
			.select({ id: appPerson.id })
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "There is no owner yet.");
		return row.id;
	};
	let pending = ceremonies.get(db);
	if (!pending) {
		pending = new Map();
		ceremonies.set(db, pending);
	}
	return {
		db,
		now: clock,
		records,
		clients: createOidcClients(
			db,
			new SecretStore(db, dataKey, clock),
			clock,
			records,
		),
		/** The owner's passkeys for outside: made in the panel, so their ceremony runs from the panel's own origin. */
		passkeys: createGuestPasskeys(db, {
			now: clock,
			rpId: () => names.base,
			origin: () => gateway.panelOrigin(),
			kinds: ["owner"],
		}),
		owner,
		pending,
		by: {
			...auditActor(ctx),
			actor: auditActor(ctx).actor ?? "owner",
			ip: ctx.ip,
		},
		name: () =>
			ctx.deps.signIn?.hostname?.() ??
			ctx.services.cloudflare?.signInHostname() ??
			null,
		cloudflare: () => {
			const found = ctx.services.cloudflare;
			if (!found)
				throw new NeoError(
					"UNAVAILABLE",
					"A public name needs the Cloudflare tunnel: set it up in Settings first.",
				);
			return found;
		},
	};
}

export const signInProviderRouter = router({
	status: authedProcedure.query(({ ctx }) => {
		const w = world(ctx);
		const name = w.name();
		const issuer = name === null ? null : `https://${name}`;
		const at = (path: string) => (issuer === null ? null : `${issuer}${path}`);
		return {
			name,
			issuer,
			authorizeUrl: at("/authorize"),
			tokenUrl: at("/token"),
			keysUrl: at("/jwks"),
			apps: w.clients.list(),
			passkeys: w.passkeys.list(w.owner()),
		};
	}),

	/** Critical. Makes the public name `<label>.<base>`: from then on the sign-in can be reached from outside. */
	publish: criticalProcedure
		.input(z.strictObject({ label: DnsLabel }))
		.mutation(async ({ ctx, input }) => {
			const w = world(ctx);
			return { name: await w.cloudflare().publishSignIn(input.label) };
		}),

	unpublish: authedProcedure.mutation(async ({ ctx }) => {
		requirePanelSession(ctx);
		await world(ctx).cloudflare().unpublishSignIn();
		return DONE;
	}),

	/** Critical. The secret is in this answer and nowhere else. */
	clientAdd: criticalProcedure
		.input(OidcClientInput)
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			return w.clients.add(input, w.by);
		}),

	clientAddCloudflare: criticalProcedure
		.input(z.strictObject({ team: z.string().min(1).max(63) }))
		.mutation(({ ctx, input }) => {
			const w = world(ctx);
			return w.clients.addCloudflare(input.team, w.by);
		}),

	clientNewSecret: criticalProcedure.input(Ref).mutation(({ ctx, input }) => {
		const w = world(ctx);
		return { secret: w.clients.newSecret(input.id, w.by) };
	}),

	clientGive: criticalProcedure.input(Given).mutation(({ ctx, input }) => {
		const w = world(ctx);
		w.clients.give(input.id, input.person, w.by);
		return DONE;
	}),

	clientRemove: authedProcedure.input(Ref).mutation(({ ctx, input }) => {
		requirePanelSession(ctx);
		const w = world(ctx);
		w.clients.remove(input.id, w.by);
		return DONE;
	}),

	clientTake: authedProcedure.input(Given).mutation(({ ctx, input }) => {
		requirePanelSession(ctx);
		const w = world(ctx);
		w.clients.take(input.id, input.person, w.by);
		return DONE;
	}),

	/** Ends what the public sign-in gave a person out: their session there, codes and tokens. */
	signOutPerson: authedProcedure
		.input(z.strictObject({ person: Id }))
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			const known = w.db
				.select({ id: appPerson.id })
				.from(appPerson)
				.where(eq(appPerson.id, input.person))
				.get();
			if (!known) throw new NeoError("NOT_FOUND", "There is no such person.");
			w.records.endFor(input.person);
			writeAudit(w.db, w.now(), {
				...w.by,
				action: "signin.signed-out",
				target: input.person,
			});
			return DONE;
		}),

	/** Critical. The options for `navigator.credentials.create()`; one confirmation, one ceremony. */
	ownerPasskeyOptions: criticalProcedure.mutation(async ({ ctx }) => {
		const w = world(ctx);
		const options = await w.passkeys.registrationOptions(w.owner());
		w.pending.set(ctx.session.id, {
			challenge: options.challenge,
			until: w.now() + CEREMONY_MS,
		});
		return options;
	}),

	/** The browser's answer; the ceremony of this session carries the confirmation. */
	ownerPasskeyAdd: authedProcedure
		.input(
			z.strictObject({
				name: PasskeyName,
				response: z.looseObject({
					id: z.string().max(1024),
					response: z.looseObject({}),
				}),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx);
			const asked = w.pending.get(ctx.session.id);
			w.pending.delete(ctx.session.id);
			if (!asked || w.now() >= asked.until)
				throw new NeoError("CONFLICT", "Start again: add the passkey anew.");
			const made = await w.passkeys.registerOwner(
				input.name,
				asked.challenge,
				input.response as unknown as RegistrationResponseJSON,
			);
			writeAudit(w.db, w.now(), {
				...w.by,
				action: "signin.passkey.added",
				target: w.owner(),
				detail: { passkey: made.passkeyId },
			});
			return made;
		}),

	ownerPasskeyRemove: authedProcedure.input(Ref).mutation(({ ctx, input }) => {
		requirePanelSession(ctx);
		const w = world(ctx);
		w.passkeys.remove(w.owner(), input.id, w.by, { keepOne: false });
		return DONE;
	}),
});

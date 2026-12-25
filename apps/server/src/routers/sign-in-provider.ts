import { hostname } from "node:os";
import {
	DnsLabel,
	NeoError,
	OidcClientInput,
	PasskeyName,
	SIGNIN_ID,
	stillRuns,
} from "@neo/shared";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { createLoginMethod } from "../app-login/public/cf-method.js";
import { checkPublicName } from "../app-login/public/check.js";
import {
	createOidcClients,
	isCloudflare,
} from "../app-login/public/clients.js";
import {
	confirmOwnerPasskeys,
	ownerRestoredAt,
} from "../app-login/public/passkeys.js";
import { createRecords } from "../app-login/public/records.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import type { Db } from "../db/open.js";
import { appPerson } from "../db/schema.js";
import { readGatewaySettings } from "../gateway/service.js";
import { LookStore } from "../look/store.js";
import { SecretStore } from "../secrets/store.js";
import { thisMachine } from "../stacks/hand-over.js";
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
/** Several at once: one confirmation covers them. */
const GivenTo = z.strictObject({ id: Id, persons: z.array(Id).min(1).max(20) });
const DONE = { ok: true } as const;
/** The owner's yes for a login method that neod holds back from: it was restored, or runs on another server. */
const TakeOver = z.strictObject({ takeOver: z.boolean().optional() });
/** How long the panel has for the passkey's answer. */
const CEREMONY_MS = 5 * 60 * 1000;

/** What the last check of the public name found. Kept while neod runs. */
const checks = new WeakMap<
	Db,
	{ at: number; ok: boolean; problem: string | null }
>();

/** The registration under way, one for each session of the panel. */
const ceremonies = new WeakMap<
	Db,
	Map<string, { challenge: string; until: number }>
>();

/** Whether something can be given: both features, the gateway and its names. */
function enabled(ctx: Context): boolean {
	const { db, config } = ctx.deps;
	return (
		config.features.includes("app-login") &&
		config.features.includes("app-login.provider") &&
		!!ctx.services.gateway &&
		!!readGatewaySettings(db).names
	);
}

/** UNAVAILABLE when nothing can be given. What shows and what takes away always works. */
function world(ctx: Context, gives = true) {
	const { db, clock, dataKey } = ctx.deps;
	const gateway = ctx.services.gateway;
	const names = readGatewaySettings(db).names;
	if (gives && !enabled(ctx))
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
	const clients = createOidcClients(
		db,
		new SecretStore(db, dataKey, clock),
		clock,
		records,
	);
	const name = () =>
		ctx.deps.signIn?.hostname?.() ??
		ctx.services.cloudflare?.signInHostname() ??
		null;
	return {
		db,
		now: clock,
		records,
		clients,
		/** The login method neod keeps in the owner's Cloudflare account. */
		method: createLoginMethod({
			db,
			clock,
			clients,
			cloudflare: ctx.services.cloudflare,
			host: name,
			serverName: () => new LookStore(db).local().name ?? hostname(),
			machine: thisMachine,
		}),
		/** The owner's passkeys for outside: made in the panel, so their ceremony runs from the panel's own origin. */
		passkeys: createGuestPasskeys(db, {
			now: clock,
			rpId: () => names?.base ?? null,
			origin: () => gateway?.panelOrigin() ?? null,
			kinds: ["owner"],
		}),
		owner,
		pending,
		by: {
			...auditActor(ctx),
			actor: auditActor(ctx).actor ?? "owner",
			ip: ctx.ip,
		},
		name,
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
		const w = world(ctx, false);
		const name = w.name();
		const issuer = name === null ? null : `https://${name}`;
		const restoredAt = ownerRestoredAt(w.db);
		const at = (path: string) => (issuer === null ? null : `${issuer}${path}`);
		return {
			name,
			/** The domain a public name is made under; null while neod has no names. */
			base: readGatewaySettings(w.db).names?.base ?? null,
			/** The one address of the panel an outside passkey can be added from. */
			panel: ctx.services.gateway?.panelOrigin() ?? null,
			/** A public name that is there and does not work; it can only be taken down. */
			broken:
				name === null
					? (ctx.services.cloudflare?.signInBroken() ?? null)
					: null,
			issuer,
			authorizeUrl: at("/authorize"),
			tokenUrl: at("/token"),
			keysUrl: at("/jwks"),
			apps: w.clients
				.list()
				.map((app) => ({ ...app, cloudflare: isCloudflare(app.redirectUris) })),
			passkeys: w.passkeys.list(w.owner()).map((key) => ({
				...key,
				/** True: not usable until the owner has confirmed after a restore. */
				waiting: restoredAt !== null && key.createdAt <= restoredAt,
			})),
			enabled: enabled(ctx),
			/** Without one the owner cannot be named to an app. */
			ownerEmail: !!w.db
				.select({ email: appPerson.email })
				.from(appPerson)
				.where(eq(appPerson.kind, "owner"))
				.get()?.email,
			restoredAt,
			/** What the last check of the public name found; null since neod started. */
			checked: checks.get(w.db) ?? null,
		};
	}),

	/** Asks the public name as Cloudflare would, and keeps what came back. */
	check: authedProcedure.mutation(async ({ ctx }) => {
		requirePanelSession(ctx);
		const w = world(ctx);
		const name = w.name();
		if (name === null)
			throw new NeoError("CONFLICT", "The sign-in is not published.");
		const found = await checkPublicName(name);
		const kept = { at: w.now(), ok: found.ok, problem: found.problem };
		checks.set(w.db, kept);
		return kept;
	}),

	/** Critical. The owner has looked through their passkeys after a restore. */
	ownerPasskeysConfirm: criticalProcedure.mutation(({ ctx }) => {
		const w = world(ctx);
		confirmOwnerPasskeys(w.db, w.now(), w.by);
		return DONE;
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
		await world(ctx, false).cloudflare().unpublishSignIn();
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

	/**
	 * Critical. Where neod made the app's login method at Cloudflare, the new secret goes there and is in no answer.
	 */
	clientNewSecret: criticalProcedure
		.input(Ref)
		.mutation(async ({ ctx, input }) => {
			const w = world(ctx);
			const sent = await w.method.changeSecret(input.id, w.by);
			if (sent) return { secret: null, ...sent };
			return {
				secret: w.clients.newSecret(input.id, w.by),
				applied: true,
				problem: null,
			};
		}),

	/** What is at Cloudflare for the app "Cloudflare". Null: nothing to say, and Cloudflare was not asked. */
	cloudflareMethod: authedProcedure.query(({ ctx }) => {
		requirePanelSession(ctx);
		return world(ctx, false).method.status();
	}),

	/** The Access applications the owner is shown before a login method is added or removed. */
	cloudflareApplications: authedProcedure.query(({ ctx }) => {
		requirePanelSession(ctx);
		return world(ctx, false).method.applications();
	}),

	/** Critical. Makes the login method at Cloudflare. */
	cloudflareSetUp: criticalProcedure
		.input(
			z.strictObject({
				id: Id,
				seen: z.array(z.string().max(100)).max(2000),
				partial: z.boolean(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const w = world(ctx);
			await w.method.setUp(input, w.by);
			return w.method.status();
		}),

	/** Critical. Puts neod's values back. */
	cloudflareRepair: criticalProcedure
		.input(TakeOver)
		.mutation(async ({ ctx, input }) => {
			const w = world(ctx);
			await w.method.repair(input.takeOver ?? false, w.by);
			return w.method.status();
		}),

	/** Critical. Also with the feature off: it takes something away. */
	cloudflareRemove: criticalProcedure
		.input(TakeOver.extend({ orKeep: z.boolean().optional() }))
		.mutation(async ({ ctx, input }) => {
			const w = world(ctx, false);
			return w.method.remove(
				input.takeOver ?? false,
				input.orKeep ?? false,
				w.by,
			);
		}),

	/** neod's own note only; Cloudflare is not called. Critical: the name it kept is free afterwards. */
	cloudflareForget: criticalProcedure.mutation(({ ctx }) => {
		const w = world(ctx, false);
		w.method.forget(w.by);
		return DONE;
	}),

	clientGive: criticalProcedure.input(GivenTo).mutation(({ ctx, input }) => {
		const w = world(ctx);
		w.db.$client
			.transaction(() => {
				for (const person of input.persons)
					w.clients.give(input.id, person, w.by);
			})
			.immediate();
		return DONE;
	}),

	clientRemove: authedProcedure.input(Ref).mutation(({ ctx, input }) => {
		requirePanelSession(ctx);
		const w = world(ctx, false);
		w.clients.remove(input.id, w.by);
		return DONE;
	}),

	clientTake: authedProcedure.input(Given).mutation(({ ctx, input }) => {
		requirePanelSession(ctx);
		const w = world(ctx, false);
		w.clients.take(input.id, input.person, w.by);
		return DONE;
	}),

	/** Ends what the public sign-in gave a person out: their session there, codes and tokens. */
	signOutPerson: authedProcedure
		.input(z.strictObject({ person: Id }))
		.mutation(({ ctx, input }) => {
			requirePanelSession(ctx);
			const w = world(ctx, false);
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
			if (!asked || !stillRuns(asked.until, w.now(), CEREMONY_MS))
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
		const w = world(ctx, false);
		w.passkeys.remove(w.owner(), input.id, w.by, { keepOne: false });
		return DONE;
	}),
});

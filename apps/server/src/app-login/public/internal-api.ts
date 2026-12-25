import { createHash } from "node:crypto";
import {
	PasskeyOptionsAsk,
	PasskeyVerifyAsk,
	PersonEmail,
	PersonShortName,
	type ProviderClient,
	RecordModel,
	RecordPut,
	SIGNIN_BODY_LIMIT,
	SIGNIN_ID,
	SignedIn,
	type SignInAccount,
	type SignInConfig,
	SignInEvent,
	stillRuns,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { z } from "zod";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import { appPerson } from "../../db/schema.js";
import type { OidcClients } from "./clients.js";
import type { ProviderKeys } from "./keys.js";
import type { SignInLog } from "./log.js";
import { ChallengesFull } from "./passkeys.js";
import type { Records } from "./records.js";

// All that `neo-signin-public` may ask neod, on a Unix socket only the group of that service can open. No session, cookie
// or token of neod's is read here: being able to connect is the right to ask. Every id is checked before it is used, and an
// error answers with a code and nothing else.

/** The socket of neo-signin-public: where the tunnel sends the public name of the sign-in. */
export const SIGNIN_PUBLIC_SOCKET = "/run/neo-signin-public.sock";
/** The longest a record of the provider may live, whatever is asked for: the sign-in session's own ten minutes. */
const MAX_RECORD_S = 10 * 60;
const EVENT_EVERY_MS = 60_000;

/** The passkeys that sign people in from outside, checked by neod. */
export interface PublicPasskeys {
	/** `ip` is the visitor's: one network holds only so many challenges. */
	options(interaction: string, ip?: string): Promise<object>;
	verify(
		input: PasskeyVerifyAsk,
	): Promise<
		{ sub: string } | { reason: "passkey" | "no-access" | "off" | "no-email" }
	>;
}

export interface SignInDoorDeps {
	db: Db;
	clock: () => number;
	/** The public name the sign-in is published under; null while there is none. */
	hostname: () => string | null;
	/** The domain passkeys are made for; null while neod has none. */
	rpId: () => string | null;
	keys: ProviderKeys;
	clients: OidcClients;
	records: Records;
	/** Absent: nobody can sign in, and the answer says that sign-in is off. */
	passkeys?: PublicPasskeys;
	/** Where a code given to an app is written down. */
	log?: SignInLog;
	/** The kind of an error that was answered with 500. */
	onError?: (name: string) => void;
}

const Id = z.string().regex(SIGNIN_ID);
const Named = z.object({ id: Id });
const Stored = z.object({ model: RecordModel, id: Id });
const ByUid = z.object({ model: RecordModel, uid: Id });

/** Who `sub` is, for an app they may use; without one, only whether they are there. */
function accountOf(
	db: Db,
	clients: OidcClients,
	sub: string,
	clientId: string | undefined,
	ended: number | null,
): SignInAccount | null {
	const person = db.select().from(appPerson).where(eq(appPerson.id, sub)).get();
	if (person?.state !== "active") return null;
	const email = PersonEmail.safeParse(person.email);
	const user = PersonShortName.safeParse(person.shortName);
	if (!email.success || !user.success) return null;
	if (clientId !== undefined && !clients.mayUse(sub, clientId)) return null;
	return {
		sub: person.id,
		email: email.data,
		name: person.displayName.trim() || user.data,
		preferred_username: user.data,
		groups: [person.kind],
		...(ended === null ? {} : { endedAt: Math.floor(ended / 1000) }),
	};
}

export function createSignInDoor(deps: SignInDoorDeps): FastifyInstance {
	const { db, clock, records, clients } = deps;
	const app = fastify({
		logger: false,
		bodyLimit: SIGNIN_BODY_LIMIT,
		exposeHeadRoutes: false,
		forceCloseConnections: true,
		routerOptions: { maxParamLength: 128 },
	});

	const none = (reply: FastifyReply, status: number) =>
		reply.code(status).send({ code: status });
	app.setNotFoundHandler((_request, reply) => none(reply, 404));
	app.setErrorHandler((error, _request, reply) => {
		// a shape that does not fit says which field and what was in it: only the status goes back
		if (error instanceof z.ZodError) return none(reply, 400);
		const status = (error as { statusCode?: number }).statusCode;
		if (status && status >= 400 && status < 500) return none(reply, status);
		deps.onError?.(error instanceof Error ? error.name : "Error");
		return none(reply, 500);
	});

	app.get("/config", async (_request, reply) => {
		const hostname = deps.hostname();
		const rpId = deps.rpId();
		if (!hostname || !rpId) return none(reply, 404);
		const keys = await deps.keys.privateJwks();
		if (!keys) return none(reply, 404);
		const ids = clients.list().map((client) => client.id);
		return {
			hostname,
			rpId,
			// what the public part has to start anew for: its name, its passkey domain, its keys and their order
			version: createHash("sha256")
				.update(JSON.stringify([hostname, rpId, keys.map((key) => key.kid)]))
				.digest("base64url"),
			keys: keys as unknown as Record<string, unknown>[],
			clients: ids,
		} satisfies SignInConfig;
	});

	app.get("/client/:id", async (request, reply) => {
		const { id } = Named.parse(request.params);
		const client: ProviderClient | null = clients.metadata(id);
		return client ?? none(reply, 404);
	});

	app.get("/account/:id", async (request, reply) => {
		const { id } = Named.parse(request.params);
		const { client } = z.object({ client: Id.optional() }).parse(request.query);
		const ended = records.endedAt(id);
		return accountOf(db, clients, id, client, ended) ?? none(reply, 404);
	});

	app.put("/record/:model/:id", async (request, reply) => {
		const { model, id } = Stored.parse(request.params);
		const { payload, expiresIn } = RecordPut.parse(request.body);
		const kept = records.upsert(
			model,
			id,
			payload,
			Math.min(expiresIn, MAX_RECORD_S),
		);
		return reply.code(kept === "stored" ? 204 : 429).send();
	});

	const found = (reply: FastifyReply, payload: object | null) =>
		payload ? { payload } : none(reply, 404);

	app.get("/record/:model/:id", async (request, reply) => {
		const { model, id } = Stored.parse(request.params);
		return found(reply, records.find(model, id));
	});

	app.get("/record/:model/by-uid/:uid", async (request, reply) => {
		const { model, uid } = ByUid.parse(request.params);
		return found(reply, records.findByUid(model, uid));
	});

	app.post("/record/:model/:id/consume", async (request, reply) => {
		const { model, id } = Stored.parse(request.params);
		return reply.code(records.consume(model, id) ? 204 : 409).send();
	});

	app.delete("/record/:model/:id", async (request, reply) => {
		const { model, id } = Stored.parse(request.params);
		records.destroy(model, id);
		return reply.code(204).send();
	});

	app.delete("/grant/:id", async (request, reply) => {
		records.revokeByGrantId(Named.parse(request.params).id);
		return reply.code(204).send();
	});

	app.post("/passkey/options", async (request, reply) => {
		const { interaction, ip } = PasskeyOptionsAsk.parse(request.body);
		if (!deps.passkeys) return none(reply, 404);
		try {
			return { options: await deps.passkeys.options(interaction, ip) };
		} catch (error) {
			if (error instanceof ChallengesFull) return none(reply, 429);
			throw error;
		}
	});

	app.post("/passkey/verify", async (request, reply) => {
		const input = PasskeyVerifyAsk.parse(request.body);
		const outcome = deps.passkeys
			? await deps.passkeys.verify(input)
			: ({ reason: "off" } as const);
		return reply.code("sub" in outcome ? 200 : 403).send(outcome);
	});

	app.post("/signed-in", async (request, reply) => {
		deps.log?.code(SignedIn.parse(request.body));
		return reply.code(204).send();
	});

	/** When each reason was last written: what a stranger does must not fill the activity log. */
	const written = new Map<string, number>();
	app.post("/event", async (request, reply) => {
		const { reason, client } = SignInEvent.parse(request.body);
		const now = clock();
		const until = (written.get(reason) ?? 0) + EVENT_EVERY_MS;
		if (!stillRuns(until, now, EVENT_EVERY_MS)) {
			written.set(reason, now);
			writeAudit(db, now, {
				actor: "sign-in",
				action: `signin.${reason}`,
				// only an app that is registered is named
				target: client && clients.metadata(client) ? client : undefined,
			});
		}
		return reply.code(204).send();
	});

	return app;
}

import { randomBytes } from "node:crypto";
import {
	DnsLabel,
	NeoError,
	OidcClientInput,
	PersonEmail,
	type ProviderClient,
	stillRuns,
} from "@neo/shared";
import { and, asc, count, eq } from "drizzle-orm";
import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import {
	appPerson,
	oidcClient,
	oidcClientAccess,
	sealedSecret,
	setting,
} from "../../db/schema.js";
import type { SecretStore } from "../../secrets/store.js";
import type { Records } from "./records.js";

// The apps that sign people in through the sign-in from outside, registered by the owner by hand. Each is a confidential
// client: it has a secret, which is shown once and sealed in the secret store. The owner may use every app; a guest only the
// ones given to them. That is read at every call, and taking it away ends what was open.

export const MAX_CLIENTS = 20;

/** Whether an app is Cloudflare Access: its way back is Cloudflare's. */
export const isCloudflare = (redirectUris: readonly string[]): boolean =>
	redirectUris.some(
		(uri) =>
			URL.canParse(uri) &&
			new URL(uri).host.endsWith(".cloudflareaccess.com") &&
			new URL(uri).pathname === "/cdn-cgi/access/callback",
	);
const SECRET_PREFIX = "app-login/client/";
/** After an app's secret name: its new secret that Cloudflare does not have yet. */
export const WAITING = "/next";
export const waitingSecretName = (id: string) => SECRET_PREFIX + id + WAITING;

/** After an app's id, the setting that says since when neod does not know whether Cloudflare has its waiting secret. */
const UNSURE = "signin-secret-unsure:";
/** How long both secrets are right then. */
const BOTH_MS = 24 * 3_600_000;

/**
 * Whether neod knows which secret Cloudflare has. It does not after an answer that got lost, or when it stopped while it
 * sent one: `both` are right then, and after a day `old` alone (the one in use) until a later send gets a clear answer.
 * The first look after the day deletes the waiting one, so the later send carries the one in use.
 */
export function unsureSecret(
	db: Db,
	clientId: string,
	now: number,
): "both" | "old" | null {
	const key = eq(setting.key, UNSURE + clientId);
	const row = db.select().from(setting).where(key).get();
	const value = row?.value as { since?: unknown; over?: unknown } | undefined;
	const since = value?.since;
	if (typeof since !== "number") return null;
	if (value?.over) return "old";
	if (now < since + BOTH_MS)
		return stillRuns(since + BOTH_MS, now, BOTH_MS) ? "both" : "old";
	// seen to be over: the new one goes for good, so that no clock brings it back
	db.delete(sealedSecret)
		.where(eq(sealedSecret.name, waitingSecretName(clientId)))
		.run();
	db.update(setting)
		.set({ value: { since, over: true }, updatedAt: now })
		.where(key)
		.run();
	return "old";
}

/** Who acts, as `auditActor` says it. */
export interface By {
	actor?: string;
	detail?: Record<string, unknown>;
}

export interface OidcClients {
	list(): Array<{
		id: string;
		name: string;
		redirectUris: string[];
		/** The guests who were given the app. */
		people: string[];
		createdAt: number;
	}>;
	/** The secret is returned here and nowhere again. */
	add(input: OidcClientInput, by: By): { id: string; secret: string };
	/** Cloudflare Access of the Zero Trust team `teamName` (`<teamName>.cloudflareaccess.com`). */
	addCloudflare(teamName: string, by: By): { id: string; secret: string };
	newSecret(id: string, by: By): string;
	/**
	 * For an app whose secret neod also keeps at Cloudflare: a new one waits beside the one in use until Cloudflare has it.
	 * `latest` is the newest (the waiting one, else the one in use); `use` makes one of them the one in use; `drop` forgets
	 * the waiting one.
	 *
	 * `sending` is called before the waiting one goes out: until a clear answer, neod cannot tell which one Cloudflare has
	 * (`unsure`). It is true for the call that began that doubt, and only that call's refusal may end it (`refused`): a
	 * refusal of a later send says nothing about an earlier one. `use` of the waiting one and `drop` end it too.
	 */
	secrets: {
		stage(id: string): void;
		latest(id: string): string;
		waiting(id: string): boolean;
		sending(id: string): boolean;
		refused(id: string): void;
		unsure(id: string): "both" | "old" | null;
		use(id: string, secret: string, by: By): void;
		drop(id: string): void;
	};
	remove(id: string, by: By): void;
	give(clientId: string, personId: string, by: By): void;
	take(clientId: string, personId: string, by: By): void;
	/** What the provider is told. Null: no such app, or its secret does not open. */
	metadata(id: string): ProviderClient | null;
	/** Read at every call. */
	mayUse(personId: string, clientId: string): boolean;
}

const random = (bytes: number) => randomBytes(bytes).toString("base64url");

export function createOidcClients(
	db: Db,
	secrets: SecretStore,
	clock: () => number,
	records: Records,
): OidcClients {
	const rowOf = (id: string) =>
		db.select().from(oidcClient).where(eq(oidcClient.id, id)).get();

	const known = (id: string) => {
		const row = rowOf(id);
		if (!row) throw new NeoError("NOT_FOUND", "there is no such app");
		return row;
	};

	const personRow = (id: string) =>
		db.select().from(appPerson).where(eq(appPerson.id, id)).get();

	const access = (clientId: string, personId: string) =>
		and(
			eq(oidcClientAccess.clientId, clientId),
			eq(oidcClientAccess.personId, personId),
		);

	const unlocked = () => {
		if (!secrets.available)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
	};

	/** The change and its line in the activity log, together or not at all. A change that changed nothing has no line. */
	const change = (
		by: By,
		action: string,
		target: string,
		make: () => unknown,
		detail?: Record<string, unknown>,
	) =>
		db.$client
			.transaction(() => {
				if (make() === false) return;
				writeAudit(db, clock(), {
					actor: by.actor,
					action: `signin.client.${action}`,
					target,
					...(by.detail || detail
						? { detail: { ...by.detail, ...detail } }
						: {}),
				});
			})
			.immediate();

	const add = (input: OidcClientInput, by: By) => {
		unlocked();
		const { name, redirectUris } = OidcClientInput.parse(input);
		const id = random(16);
		const secret = random(32);
		change(by, "added", id, () => {
			const there = db.select({ n: count() }).from(oidcClient).get()?.n ?? 0;
			if (there >= MAX_CLIENTS)
				throw new NeoError(
					"CONFLICT",
					`There are already ${MAX_CLIENTS} apps here: remove one first.`,
				);
			db.insert(oidcClient)
				.values({ id, name, redirectUris, createdAt: clock() })
				.run();
			secrets.put(SECRET_PREFIX + id, secret);
		});
		return { id, secret };
	};

	const read = (name: string) => secrets.get(name)?.reveal();
	const waitingName = (id: string) => SECRET_PREFIX + id + WAITING;
	const settle = (id: string) =>
		db
			.delete(setting)
			.where(eq(setting.key, UNSURE + id))
			.run();
	/** The waiting secret and the doubt about it go together. */
	const dropWaiting = (id: string) => {
		secrets.delete(waitingName(id));
		settle(id);
	};

	return {
		secrets: {
			stage(id) {
				unlocked();
				known(id);
				secrets.put(waitingName(id), random(32));
			},
			latest(id) {
				unlocked();
				// asked first: a day that is over takes the waiting one with it
				unsureSecret(db, id, clock());
				const secret = read(waitingName(id)) ?? read(SECRET_PREFIX + id);
				if (!secret)
					throw new NeoError("UNAVAILABLE", "this app's secret is gone");
				return secret;
			},
			waiting: (id) => secrets.has(waitingName(id)),
			sending(id) {
				if (!secrets.has(waitingName(id))) return false;
				return (
					db
						.insert(setting)
						.values({
							key: UNSURE + id,
							value: { since: clock() },
							updatedAt: clock(),
						})
						// the day counts from the first send whose answer is missing
						.onConflictDoNothing()
						.run().changes === 1
				);
			},
			refused: settle,
			unsure: (id) => unsureSecret(db, id, clock()),
			use(id, secret, by) {
				unlocked();
				// another one may have been staged while this one was on its way: that one keeps waiting
				const settled = () => {
					if (read(waitingName(id)) === secret) secrets.delete(waitingName(id));
					// a send went through: with none waiting there is no doubt left
					if (!secrets.has(waitingName(id))) settle(id);
				};
				if (!rowOf(id) || read(SECRET_PREFIX + id) === secret) return settled();
				change(by, "secret-changed", id, () => {
					secrets.put(SECRET_PREFIX + id, secret);
					settled();
					records.endClient(id);
				});
			},
			drop: dropWaiting,
		},

		list() {
			const given = db.select().from(oidcClientAccess).all();
			return db
				.select()
				.from(oidcClient)
				.orderBy(asc(oidcClient.createdAt))
				.all()
				.map((row) => ({
					id: row.id,
					name: row.name,
					redirectUris: row.redirectUris as string[],
					people: given
						.filter((a) => a.clientId === row.id)
						.map((a) => a.personId),
					createdAt: row.createdAt,
				}));
		},

		add,

		addCloudflare(teamName, by) {
			const team = DnsLabel.parse(teamName);
			return add(
				{
					name: "Cloudflare Access",
					redirectUris: [
						`https://${team}.cloudflareaccess.com/cdn-cgi/access/callback`,
					],
				},
				by,
			);
		},

		newSecret(id, by) {
			unlocked();
			const secret = random(32);
			change(by, "secret-changed", id, () => {
				known(id);
				secrets.put(SECRET_PREFIX + id, secret);
				// an older one that still waited for Cloudflare must never replace this one
				dropWaiting(id);
				records.endClient(id);
			});
			return secret;
		},

		remove(id, by) {
			change(by, "removed", id, () => {
				known(id);
				db.delete(oidcClient).where(eq(oidcClient.id, id)).run();
				secrets.delete(SECRET_PREFIX + id);
				dropWaiting(id);
				records.endClient(id);
			});
		},

		give(clientId, personId, by) {
			change(
				by,
				"given",
				clientId,
				() => {
					known(clientId);
					const person = personRow(personId);
					if (!person || person.state === "removed")
						throw new NeoError("NOT_FOUND", "there is no such person");
					if (person.kind === "owner")
						throw new NeoError("INVALID", "the owner may use every app");
					return (
						db
							.insert(oidcClientAccess)
							.values({ clientId, personId, createdAt: clock() })
							.onConflictDoNothing()
							.run().changes > 0
					);
				},
				{ person: personId },
			);
		},

		take(clientId, personId, by) {
			change(
				by,
				"taken",
				clientId,
				() => {
					known(clientId);
					const { changes } = db
						.delete(oidcClientAccess)
						.where(access(clientId, personId))
						.run();
					// also when they were not given it: whatever is open there ends
					records.endFor(personId, clientId);
					return changes > 0;
				},
				{ person: personId },
			);
		},

		metadata(id) {
			const row = rowOf(id);
			if (!row) return null;
			let secret: string | undefined;
			try {
				secret = secrets.get(SECRET_PREFIX + id)?.reveal();
			} catch {
				// sealed under another key: the app cannot be served
				return null;
			}
			// made by neod and sent to Cloudflare only: right as well while nobody knows which of the two is there
			const next =
				unsureSecret(db, id, clock()) === "both"
					? read(waitingName(id))
					: undefined;
			return secret
				? {
						client_id: row.id,
						client_secret: secret,
						...(next ? { client_secret_next: next } : {}),
						client_name: row.name,
						redirect_uris: row.redirectUris as string[],
					}
				: null;
		},

		mayUse(personId, clientId) {
			const person = personRow(personId);
			if (person?.state !== "active" || !rowOf(clientId)) return false;
			if (!PersonEmail.safeParse(person.email).success) return false;
			return (
				person.kind === "owner" ||
				!!db
					.select()
					.from(oidcClientAccess)
					.where(access(clientId, personId))
					.get()
			);
		},
	};
}

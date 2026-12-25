import {
	type AttentionItem,
	CF_METHOD_RIGHT,
	CF_METHOD_RIGHT_MISSING,
	CF_ONLY_METHOD,
	CF_SHORT_LIST,
	type CfApplication,
	type CfApplications,
	type CfMethodStatus,
	type CfRemoved,
	cfSecretDoubt,
	NeoError,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { writeAudit } from "../../auth/audit.js";
import {
	type AccessDeps,
	organization,
	readApps,
} from "../../cloudflare/access.js";
import { CloudflareError } from "../../cloudflare/client.js";
import {
	createEntry,
	deleteEntry,
	getEntry,
	type IdpBody,
	type IdpEntry,
	listEntries,
	replaceEntry,
} from "../../cloudflare/identity-providers.js";
import type { CloudflareService } from "../../cloudflare/service.js";
import {
	type RequiredScope,
	readCloudflareSettings,
} from "../../cloudflare/settings.js";
import type { Db } from "../../db/open.js";
import { oidcClient, sealedSecret, setting } from "../../db/schema.js";
import {
	type By,
	isCloudflare,
	type OidcClients,
	unsureSecret,
	waitingSecretName,
} from "./clients.js";

// The login method neod makes in the owner's Cloudflare account, for the app "Cloudflare" of the sign-in from outside.
// neod writes one entry only: the one whose id it stored when it asked Cloudflare to make it, and only while that entry
// still has neod's app ID. Nothing here writes on its own: each change at Cloudflare comes from a click of the owner, and
// after a restore or on another server it asks once more. The secret goes from the secret store into the body of the call
// and nowhere else; what Cloudflare says to a refused write is not passed on, as it may repeat what was sent.

/** Where neod keeps what it made; `auth/sign-outs.ts` marks it after a restore. */
export const CF_METHOD_KEY = "signin-cloudflare-method";

const SCOPES = ["openid", "email", "profile"];
const CLAIMS = ["preferred_username", "groups"];
const EMAIL_CLAIM = "email";

const Stored = z.object({
	clientId: z.string(),
	accountId: z.string(),
	/** Null: asked for, and not known yet whether Cloudflare made it. */
	idpId: z.string().nullable(),
	name: z.string(),
	/** The public name of the sign-in the entry points at. */
	host: z.string(),
	/** Names neod asked the entry to point at and got no clear answer about: it may point at one of them. */
	maybeAt: z.array(z.string()).default([]),
	/** The server it was made on (a hash of its machine ID): a copy of the database is another one. */
	machine: z.string(),
	afterRestore: z.boolean().default(false),
	/** Why Cloudflare does not have the newest secret. */
	problem: z.string().nullable().default(null),
});
type Stored = z.infer<typeof Stored>;

export interface LoginMethodDeps {
	db: Db;
	clock: () => number;
	clients: OidcClients;
	cloudflare:
		| Pick<CloudflareService, "withAccess" | "readAccess" | "keepDefaultIdps">
		| undefined;
	/** The sign-in's public name; null while it is not online. */
	host(): string | null;
	serverName(): string;
	machine(): string;
}

function readStored(db: Db): Stored | null {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, CF_METHOD_KEY))
		.get();
	if (!row) return null;
	const parsed = Stored.safeParse(row.value);
	// never taken for "nothing made": that would make a second one
	if (!parsed.success)
		throw new NeoError(
			"UNAVAILABLE",
			"neod cannot read what it stored about its login method at Cloudflare.",
		);
	return parsed.data;
}

/** What a 401 or 403 of Cloudflare becomes; a window shows it whole. */
const REFUSED = `Cloudflare refused it: the key may not do this. ${CF_METHOD_RIGHT}`;

/** One neod asked for and never heard of, where what is there is not what it asked for. */
const UNTOLD =
	"Cloudflare has a login method with this app’s ID that neod cannot tell is its own. Delete it at Cloudflare, or let neod forget it.";

/** A refused or lost call in neod's own words. */
function said(error: unknown): NeoError {
	if (error instanceof NeoError) return error;
	if (!(error instanceof CloudflareError)) throw error;
	if (error.status === 401 || error.status === 403)
		return new NeoError("FORBIDDEN", REFUSED);
	return new NeoError(
		"UNAVAILABLE",
		error.status === 0
			? "Cloudflare did not answer."
			: `Cloudflare did not do it (it answered ${error.status}).`,
	);
}

/** Cloudflare said no, or the call never left: nothing was made. */
const surelyNot = (error: unknown) =>
	error instanceof NeoError ||
	(error instanceof CloudflareError &&
		// an earlier try of the same call got no answer: this one's no says nothing about that one
		!error.maybeDone &&
		error.status >= 400 &&
		error.status < 500 &&
		error.status !== 408);

const sameSet = (a: readonly string[], b: readonly string[]) =>
	JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...b].sort());

/** What differs from what neod sends, by the names of Cloudflare's form. The secret cannot be compared. */
function differences(entry: IdpEntry, made: Stored, host: string): string[] {
	const at = (path: string) => `https://${host}${path}`;
	const same: Array<[string, boolean]> = [
		["Name", entry.name === made.name],
		["Type", entry.type === "oidc"],
		["App ID", entry.clientId === made.clientId],
		["Auth URL", entry.authUrl === at("/authorize")],
		["Token URL", entry.tokenUrl === at("/token")],
		["Certificate URL", entry.certsUrl === at("/jwks")],
		["PKCE", entry.pkce],
		["OIDC scopes", sameSet(entry.scopes, SCOPES)],
		["OIDC claims", sameSet(entry.claims, CLAIMS)],
		["Email claim", (entry.emailClaim ?? EMAIL_CLAIM) === EMAIL_CLAIM],
	];
	return same.filter(([, ok]) => !ok).map(([field]) => field);
}

/** Whether this is the entry neod asked for and never heard about: every value as neod sent it. */
const askedFor = (entry: IdpEntry, made: Stored) =>
	differences(entry, made, made.host).length === 0;

const body = (made: Stored, secret: string): IdpBody => ({
	name: made.name,
	type: "oidc",
	config: {
		client_id: made.clientId,
		client_secret: secret,
		auth_url: `https://${made.host}/authorize`,
		token_url: `https://${made.host}/token`,
		certs_url: `https://${made.host}/jwks`,
		pkce_enabled: true,
		scopes: SCOPES,
		claims: CLAIMS,
		email_claim_name: EMAIL_CLAIM,
	},
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const UNSEEN = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]+/g;
const plain = (text: string) => text.replace(UNSEEN, " ").trim().slice(0, 100);

const listed = (
	apps: Awaited<ReturnType<typeof readApps>>["apps"],
	which: (idps: string[] | undefined) => boolean,
): CfApplication[] =>
	apps
		// a bookmark is a link: it signs nobody in
		.filter((app) => app.type !== "bookmark")
		.filter((app) =>
			which(Array.isArray(app.allowed_idps) ? app.allowed_idps : undefined),
		)
		.map((app) => ({
			id: app.id,
			name: plain(app.name) || plain(app.domain) || app.id,
		}));
const everyMethod = (idps: string[] | undefined) => !idps?.length;
/** Names the method `id` and no other one the account has: without it the application may accept every one. */
const onlyThis =
	(id: string, methods: readonly IdpEntry[]) => (idps: string[] | undefined) =>
		!!idps?.includes(id) &&
		!idps.some(
			(other) => other !== id && methods.some((method) => method.id === other),
		);

/** Why the method may not be removed; null when no application is left without one. */
async function inTheWay(
	d: AccessDeps,
	id: string,
	methods: readonly IdpEntry[],
): Promise<string | null> {
	const read = await readApps(d).catch((error: unknown) => {
		if (!(error instanceof CloudflareError)) throw error;
		return null;
	});
	if (!read?.complete) return CF_SHORT_LIST;
	const only = listed(read.apps, onlyThis(id, methods));
	return only.length
		? `${CF_ONLY_METHOD} ${only.map((app) => app.name).join(", ")}.`
		: null;
}

export function createLoginMethod(deps: LoginMethodDeps) {
	const { db, clock, clients } = deps;

	const save = (made: Stored) => {
		const row = { value: Stored.parse(made), updatedAt: clock() };
		db.insert(setting)
			.values({ key: CF_METHOD_KEY, ...row })
			.onConflictDoUpdate({ target: setting.key, set: row })
			.run();
	};
	const forgetStored = () => {
		db.delete(setting).where(eq(setting.key, CF_METHOD_KEY)).run();
	};
	const audit = (by: By, what: string, target: string) =>
		writeAudit(db, clock(), {
			...by,
			action: `signin.cloudflare.${what}`,
			target,
		});
	/** The log says it where the owner let neod change what it was holding back from. */
	const withTakeOver = (by: By, takeOver: boolean): By =>
		takeOver ? { ...by, detail: { ...by.detail, takeOver: true } } : by;
	const appOf = (id: string) => clients.list().find((a) => a.id === id);
	const holdOf = (made: Stored): CfMethodStatus["held"] =>
		made.afterRestore
			? "restore"
			: made.machine === deps.machine()
				? null
				: "other-server";

	const unless = (held: boolean, takeOver: boolean) => {
		if (held && !takeOver)
			throw new NeoError(
				"CONFLICT",
				"neod was restored or runs on another server. Say that this neod may change the login method.",
			);
	};
	const sameAccount = (made: Stored, accountId: string | undefined) => {
		if (made.accountId !== accountId)
			throw new NeoError(
				"CONFLICT",
				"neod made the login method in another Cloudflare account than its key's. It changes nothing there.",
			);
	};
	const notOurs = () =>
		new NeoError(
			"FORBIDDEN",
			"That login method no longer has neod's app ID: neod does not change it.",
		);

	/** Inside the Cloudflare service's one-write-at-a-time, with a key checked for `need`. */
	async function access<T>(
		need: RequiredScope[],
		run: (
			d: AccessDeps,
			service: NonNullable<LoginMethodDeps["cloudflare"]>,
		) => Promise<T>,
	): Promise<T> {
		const service = deps.cloudflare;
		if (!service)
			throw new NeoError("UNAVAILABLE", "Cloudflare is not set up yet.");
		try {
			return await service.withAccess(need, (d) => run(d, service));
		} catch (error) {
			throw said(error);
		}
	}

	/** As `access`, for calls that only read: outside the one-write-at-a-time, so that nothing waits behind them. */
	async function read<T>(
		need: RequiredScope[],
		run: (d: AccessDeps) => Promise<T>,
	): Promise<T> {
		const service = deps.cloudflare;
		if (!service)
			throw new NeoError("UNAVAILABLE", "Cloudflare is not set up yet.");
		try {
			return await service.readAccess(need, run);
		} catch (error) {
			throw said(error);
		}
	}

	/** Sends neod's values to the entry, with the newest secret, and records that it has them. */
	async function send(d: AccessDeps, id: string, made: Stored, by: By) {
		const next = {
			...made,
			idpId: id,
			host: deps.host() ?? made.host,
			machine: deps.machine(),
			maybeAt: [],
			afterRestore: false,
			problem: null,
		};
		const secret = clients.secrets.latest(made.clientId);
		// marked first: a neod that stops during the call does not know either
		const began = clients.secrets.sending(made.clientId);
		const moves = next.host !== made.host;
		if (moves) save({ ...made, maybeAt: [...made.maybeAt, next.host] });
		try {
			await replaceEntry(d, id, body(next, secret));
		} catch (error) {
			if (surelyNot(error)) {
				if (began) clients.secrets.refused(made.clientId);
				if (moves) save(made);
				throw error;
			}
			const unsure = clients.secrets.unsure(made.clientId);
			if (unsure)
				throw new NeoError(
					"UNAVAILABLE",
					// without an ID this is the taking over of one, which the card offers as setting up
					cfSecretDoubt(unsure, made.idpId ? "Repair" : "Set it up again"),
				);
			throw error;
		}
		save(next);
		clients.secrets.use(made.clientId, secret, by);
	}

	/** What is at Cloudflare now, beside what neod stored. */
	async function look(
		d: AccessDeps,
		made: Stored | null,
		app: string,
	): Promise<
		Pick<CfMethodStatus, "state"> & { fields?: string[]; added?: string[] }
	> {
		const entries = await listEntries(d);
		const anothers = () => ({
			state: entries.some((e) => e.clientId === app)
				? ("by-hand" as const)
				: ("not-set-up" as const),
		});
		if (!made) return anothers();
		if (made.accountId !== d.accountId) return { state: "other-account" };
		if (made.idpId === null)
			return entries.some((e) => askedFor(e, made))
				? { state: "unfinished" }
				: anothers();
		if (!entries.some((e) => e.id === made.idpId)) return { state: "gone" };
		const entry = await getEntry(d, made.idpId);
		if (!entry) return { state: "gone" };
		if (entry.clientId !== made.clientId) return { state: "not-ours" };
		const fields = differences(entry, made, deps.host() ?? made.host);
		return {
			state: fields.length ? "changed" : "ready",
			fields,
			added: entry.added,
		};
	}

	/** Null: there is no app for Cloudflare and nothing of neod's there; then Cloudflare is not asked. */
	async function status(): Promise<CfMethodStatus | null> {
		let made: Stored | null;
		try {
			made = readStored(db);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			// said on the page, where "Let neod forget it" is the way out
			return {
				state: "unknown",
				app:
					clients.list().find((a) => isCloudflare(a.redirectUris))?.id ?? null,
				orphan: false,
				byNeod: true,
				fields: [],
				added: [],
				keeps: [],
				name: null,
				held: null,
				waiting: false,
				unsure: null,
				problem: error.message,
			};
		}
		const app =
			made?.clientId ??
			clients.list().find((a) => isCloudflare(a.redirectUris))?.id;
		if (app === undefined) return null;
		// asked first: a day that is over takes the waiting secret with it
		const unsure = clients.secrets.unsure(app);
		const known = {
			app,
			orphan: made !== null && !appOf(made.clientId),
			byNeod: made !== null,
			fields: [],
			added: [],
			keeps: made ? [...new Set([made.host, ...made.maybeAt])] : [],
			name: made?.name ?? null,
			held: made ? holdOf(made) : null,
			waiting: clients.secrets.waiting(app),
			unsure,
			problem: made?.problem ?? null,
		};
		try {
			return {
				...known,
				...(await read(["access_org_read"], (d) => look(d, made, app))),
			};
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			// reading needs no right of its own beyond those neod asks for
			const problem =
				error.message === REFUSED
					? "Cloudflare refused neod’s key."
					: error.message;
			return { ...known, state: "unknown", problem };
		}
	}

	/** Read-only: what the owner sees before a login method is added or removed. */
	async function applications(): Promise<CfApplications> {
		const made = readStored(db);
		return read(["access_apps_edit"], async (d) => {
			try {
				const { apps, complete } = await readApps(d);
				const id = made?.idpId;
				const methods = id ? await listEntries(d) : [];
				return {
					accepting: listed(apps, everyMethod),
					naming: id ? listed(apps, (idps) => !!idps?.includes(id)) : [],
					only: id ? listed(apps, onlyThis(id, methods)) : [],
					complete,
				};
			} catch (error) {
				if (!(error instanceof CloudflareError)) throw error;
				return { accepting: [], naming: [], only: [], complete: false };
			}
		});
	}

	/**
	 * Makes the login method, or takes the one neod asked for and never heard about. `seen` are the applications the
	 * owner was shown, `partial` that they were told the list may be short.
	 */
	async function setUp(
		input: { id: string; seen: string[]; partial: boolean },
		by: By,
	): Promise<void> {
		const clientId = input.id;
		const app = appOf(clientId);
		if (!app) throw new NeoError("NOT_FOUND", "there is no such app");
		const host = deps.host();
		if (!host)
			throw new NeoError(
				"CONFLICT",
				"Put the sign-in page online first: Cloudflare has to reach it.",
			);
		await access(
			["access_org_read", "access_apps_edit"],
			async (d, service) => {
				const team = (await organization(d)).authDomain.toLowerCase();
				const callback = `https://${team}/cdn-cgi/access/callback`;
				if (!app.redirectUris.every((uri) => uri === callback))
					throw new NeoError(
						"CONFLICT",
						`This app is not for the Zero Trust team of your account (${team}). Add Cloudflare with that team name.`,
					);
				const made = readStored(db);
				if (made) sameAccount(made, d.accountId);
				const entries = await listEntries(d);
				const there =
					made &&
					entries.find((e) =>
						made.idpId ? e.id === made.idpId : askedFor(e, made),
					);
				if (made && there) {
					if (made.clientId !== clientId)
						throw new NeoError(
							"CONFLICT",
							"neod made a login method for another app: remove that one first.",
						);
					if (made.idpId) return;
					// taking it over writes to it: not where another neod may be using it
					if (holdOf(made))
						throw new NeoError(
							"CONFLICT",
							"neod was restored or runs on another server, so it does not take it over. Let neod forget it, or remove it.",
						);
					if (entries.filter((e) => e.clientId === clientId).length === 1) {
						await send(d, there.id, made, by);
						audit(by, "created", clientId);
						return;
					}
				}
				if (entries.some((e) => e.clientId === clientId))
					throw new NeoError(
						"CONFLICT",
						"A login method with this app ID is there already, made by hand. neod leaves it as it is: keep using it, or remove it at Cloudflare first.",
					);

				const apps = await readApps(d).catch((error: unknown) => {
					if (!(error instanceof CloudflareError)) throw error;
					return { apps: [], complete: false };
				});
				const unseen = listed(apps.apps, everyMethod).some(
					(a) => !input.seen.includes(a.id),
				);
				if (unseen || (!apps.complete && !input.partial))
					throw new NeoError(
						"CONFLICT",
						"The list of applications changed since you looked. Look at it again.",
					);

				service.keepDefaultIdps(entries);
				const asked: Stored = {
					clientId,
					accountId: d.accountId,
					idpId: null,
					name: plain(`neod ${deps.serverName()}`),
					host,
					machine: deps.machine(),
					maybeAt: [],
					afterRestore: false,
					problem: null,
				};
				const secret = clients.secrets.latest(clientId);
				save(asked);
				// as in `send`: a new secret that waited goes out, and an unclear answer leaves both right
				const began = clients.secrets.sending(clientId);
				let id: string | null = null;
				try {
					id = await createEntry(d, body(asked, secret));
				} catch (error) {
					if (surelyNot(error)) {
						if (began) clients.secrets.refused(clientId);
						forgetStored();
						throw error;
					}
				}
				if (!id) {
					const found = await listEntries(d).then(
						(all) => all.filter((e) => askedFor(e, asked)),
						() => [],
					);
					id = found.length === 1 ? (found[0] as IdpEntry).id : null;
				}
				if (!id)
					throw new NeoError(
						"UNAVAILABLE",
						"Cloudflare did not confirm that it made the login method. Try again: neod looks for it before it makes one.",
					);
				save({ ...asked, idpId: id });
				clients.secrets.use(clientId, secret, by);
				audit(by, "created", clientId);
			},
		);
	}

	/** Puts neod's values back, the newest secret included. */
	async function repair(takeOver: boolean, by: By): Promise<void> {
		const made = readStored(db);
		const id = made?.idpId;
		if (!made || !id)
			throw new NeoError(
				"CONFLICT",
				"neod did not make a login method: there is nothing to repair.",
			);
		if (!appOf(made.clientId))
			throw new NeoError(
				"CONFLICT",
				"The app it was made for is removed here: remove it at Cloudflare.",
			);
		unless(holdOf(made) !== null, takeOver);
		if (!deps.host())
			throw new NeoError("CONFLICT", "Put the sign-in page online first.");
		await access(["access_org_read"], async (d) => {
			// another click may have changed what is stored while this one waited
			if (readStored(db)?.idpId !== id)
				throw new NeoError("CONFLICT", "It changed meanwhile: look again.");
			sameAccount(made, d.accountId);
			const entry = await getEntry(d, id);
			if (!entry)
				throw new NeoError(
					"CONFLICT",
					"It is gone at Cloudflare: set it up again.",
				);
			if (entry.clientId !== made.clientId) throw notOurs();
			if (entry.readOnly)
				throw new NeoError("FORBIDDEN", "Cloudflare holds it read-only.");
			await send(d, id, made, by);
			audit(withTakeOver(by, takeOver), "repaired", made.clientId);
		});
	}

	const FORGET = "Let neod forget it";
	/** The button the card has for finishing something, going by what is at Cloudflare; null where that cannot be read. */
	const finishButton = (made: Stored, idpId: string) =>
		read(["access_org_read"], async (d) => {
			if (made.accountId !== d.accountId) return FORGET;
			const entry = await getEntry(d, idpId);
			if (!entry) return "Set it up again";
			return entry.clientId === made.clientId ? "Repair" : FORGET;
		}).catch(() => null);

	/**
	 * A new secret for an app whose login method neod made; null for any other app. The one in use stays until Cloudflare
	 * has the new one.
	 */
	async function changeSecret(
		clientId: string,
		by: By,
	): Promise<{ applied: boolean; problem: string | null } | null> {
		const made = readStored(db);
		if (made?.clientId !== clientId) return null;
		if (!made.idpId)
			throw new NeoError(
				"CONFLICT",
				"Finish setting up the login method at Cloudflare first, or remove it or let neod forget it.",
			);
		if (holdOf(made)) {
			const press = await finishButton(made, made.idpId);
			const first =
				press === null
					? "Look at the login method under Sign-in from outside first, or let neod forget it."
					: press === FORGET
						? "Let neod forget the login method first."
						: `Press ${press} on the login method first, or let neod forget it.`;
			throw new NeoError(
				"CONFLICT",
				`neod was restored or runs on another server. ${first}`,
			);
		}
		sameAccount(made, readCloudflareSettings(db).account?.id);
		// a third one would make three that could be there: the one in doubt is finished first
		if (clients.secrets.unsure(clientId)) {
			const press = await finishButton(made, made.idpId);
			throw new NeoError(
				"CONFLICT",
				`neod does not know yet whether Cloudflare has the last new secret. ${press ? `Press ${press} first.` : "Finish that first, under Sign-in from outside."}`,
			);
		}
		clients.secrets.stage(clientId);
		/** Removed or forgotten while this one waited its turn. */
		let gone = false;
		let nowhere = false;
		try {
			await access(["access_org_read"], async (d) => {
				const now = readStored(db);
				if (!now?.idpId) {
					gone = true;
					return;
				}
				// another account would say that the entry is gone, and the secret would be taken into use
				sameAccount(now, d.accountId);
				const entry = await getEntry(d, now.idpId);
				// an entry that is gone, or is another app's now: nothing to give it to, and the owner would never see it
				if (entry?.clientId !== clientId) {
					clients.secrets.drop(clientId);
					save({ ...now, problem: null });
					nowhere = true;
					return;
				}
				// a click before this one has sent this secret already: looked at only now, since one that was dropped for
				// want of an entry waits no longer either
				if (!clients.secrets.waiting(clientId)) return;
				await send(d, entry.id, now, by);
				audit(by, "secret-sent", clientId);
			});
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			const problem =
				error.message === REFUSED ? CF_METHOD_RIGHT_MISSING : error.message;
			const now = readStored(db);
			// while it is unsure the page has that sentence already, from the status
			const said = clients.secrets.unsure(clientId) ? null : problem;
			if (now) save({ ...now, problem: said });
			return { applied: false, problem };
		}
		if (nowhere)
			throw new NeoError(
				"CONFLICT",
				"There is no login method of neod’s at Cloudflare to give it to, so nothing changed. Set it up again, or let neod forget it.",
			);
		if (gone)
			throw new NeoError(
				"CONFLICT",
				"The login method was removed or forgotten meanwhile: make the new secret again.",
			);
		return { applied: true, problem: null };
	}

	/**
	 * Removes it unless an application would be left without a login method, or neod cannot tell. `orKeep`: the app or
	 * the sign-in page is going anyway, so the answer says why it stays instead of failing.
	 */
	async function remove(
		takeOver: boolean,
		orKeep: boolean,
		by: By,
	): Promise<CfRemoved> {
		const removed: CfRemoved = { removed: true, reason: null };
		const before = readStored(db);
		if (!before)
			throw new NeoError(
				"CONFLICT",
				"neod did not make a login method: it removes only its own.",
			);
		unless(holdOf(before) !== null, takeOver);
		return access(["access_org_read", "access_apps_edit"], async (d) => {
			// read again: a click before this one may have removed it
			const made = readStored(db);
			if (!made) return removed;
			unless(holdOf(made) !== null, takeOver);
			sameAccount(made, d.accountId);
			const methods = await listEntries(d);
			const id = made.idpId ?? methods.find((e) => askedFor(e, made))?.id;
			// asked for and never heard of, and one is there that differs: not seen to be gone, and not seen to be neod's
			if (!id && methods.some((e) => e.clientId === made.clientId)) {
				if (orKeep) return { removed: false, reason: UNTOLD };
				throw new NeoError("CONFLICT", UNTOLD);
			}
			const entry = id ? await getEntry(d, id) : null;
			if (entry) {
				if (entry.clientId !== made.clientId) throw notOurs();
				const reason = await inTheWay(d, entry.id, methods);
				if (reason !== null) {
					if (orKeep) return { removed: false, reason };
					throw new NeoError("CONFLICT", reason);
				}
				let failed: unknown = null;
				try {
					await deleteEntry(d, entry.id);
				} catch (error) {
					failed = error;
				}
				// an answer can be lost after the work, or say more than was done: what is there counts
				const left = await getEntry(d, entry.id).catch((error: unknown) => {
					throw failed ?? error;
				});
				if (left)
					throw (
						failed ??
						new NeoError(
							"UNAVAILABLE",
							"Cloudflare did not remove the login method. Try again.",
						)
					);
			}
			forgetStored();
			const { clientId } = made;
			// nothing at Cloudflare needs the old one any more, and no doubt about it is left
			if (clients.secrets.waiting(clientId))
				clients.secrets.use(clientId, clients.secrets.latest(clientId), by);
			clients.secrets.drop(clientId);
			audit(withTakeOver(by, takeOver), "removed", clientId);
			return removed;
		});
	}

	/**
	 * Drops neod's note of the entry without touching Cloudflare, and a new secret that waited for it: the one in use stays
	 * neod's only one, whatever Cloudflare has.
	 */
	function forget(by: By): void {
		let made: Stored | null;
		try {
			made = readStored(db);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			// unreadable, so which app it was made for is not known either
			forgetStored();
			for (const app of clients.list())
				if (isCloudflare(app.redirectUris)) clients.secrets.drop(app.id);
			audit(by, "forgotten", "unreadable");
			return;
		}
		if (!made) return;
		forgetStored();
		clients.secrets.drop(made.clientId);
		audit(by, "forgotten", made.clientId);
	}

	return {
		status,
		applications,
		setUp,
		repair,
		changeSecret,
		remove,
		forget,
	};
}

/** Whether the entry of the note is seen to be gone. Anything unclear is no. */
async function seenGone(d: AccessDeps, made: Stored): Promise<boolean> {
	// another account than the note's cannot be looked into
	if (made.accountId !== d.accountId) return false;
	try {
		if (made.idpId !== null) return (await getEntry(d, made.idpId)) === null;
		return !(await listEntries(d)).some((e) => e.clientId === made.clientId);
	} catch {
		return false;
	}
}

/** What the note alone says about `hostname`: why neod does not give it away, or nothing. */
function kept(
	db: Db,
	hostname: string,
): { made: Stored | null; refusal: NeoError } | null {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, CF_METHOD_KEY))
		.get();
	if (!row) return null;
	const made = Stored.safeParse(row.value);
	// which name it holds cannot be told then, so none is given
	if (!made.success)
		return {
			made: null,
			refusal: new NeoError(
				"CONFLICT",
				"neod cannot read what it stored about its login method at Cloudflare, so it gives no new public name. Remove the login method at Cloudflare, then let neod forget it (Sign-in from outside; Settings > Cloudflare while that is switched off).",
			),
		};
	if (![made.data.host, ...made.data.maybeAt].includes(hostname)) return null;
	return {
		made: made.data,
		refusal: new NeoError(
			"CONFLICT",
			`neod keeps ${hostname} while its login method “${made.data.name}” at Cloudflare stands. Remove the login method from Cloudflare first (Sign-in from outside; Settings > Cloudflare while that is switched off), or choose another name.`,
		),
	};
}

/**
 * neod keeps this name while the login method stands: asking for `hostname` is refused then. The one rule for every
 * check of a name. `ask` reads at Cloudflare; where it cannot, the name stays.
 */
export async function assertNotTheMethodsName(
	db: Db,
	hostname: string,
	ask: (run: (d: AccessDeps) => Promise<boolean>) => Promise<boolean>,
): Promise<void> {
	const why = kept(db, hostname);
	if (!why) return;
	const { made } = why;
	if (made && (await ask((d) => seenGone(d, made)).catch(() => false))) return;
	throw why.refusal;
}

/** Whether neod made a login method at Cloudflare that holds this app's secret. */
export function keptAtCloudflare(db: Db, clientId: string): boolean {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, CF_METHOD_KEY))
		.get();
	// an unreadable row counts as kept: the command line must not change a secret Cloudflare may hold
	if (!row) return false;
	const made = Stored.safeParse(row.value);
	return !made.success || made.data.clientId === clientId;
}

/** The overview says it while Cloudflare does not have an app's newest secret, or neod does not know whether it has. */
export function loginMethodAttention(db: Db, now: number): AttentionItem[] {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, CF_METHOD_KEY))
		.get();
	const made = Stored.safeParse(row?.value);
	if (!made.success) return [];
	// asked first: a day that is over takes the waiting secret with it, and the doubt stays
	const unsure = unsureSecret(db, made.data.clientId, now);
	// a waiting secret says it too: neod may have stopped before it could write down why
	const waits = db
		.select({ name: sealedSecret.name })
		.from(sealedSecret)
		.where(eq(sealedSecret.name, waitingSecretName(made.data.clientId)))
		.get();
	if (!waits && !unsure && made.data.problem === null) return [];
	const app = db
		.select({ id: oidcClient.id })
		.from(oidcClient)
		.where(eq(oidcClient.id, made.data.clientId))
		.get();
	if (!app) return [];
	return [
		{
			id: "app-login-cloudflare-secret",
			level: "warn",
			title: unsure
				? "neod does not know whether Cloudflare has the new secret"
				: "Cloudflare does not have the new secret yet",
			// no button is named: which one the card has depends on what is at Cloudflare, which is not asked here
			detail: unsure
				? `${cfSecretDoubt(unsure, null)} Finish it under Sign-in from outside.`
				: "The old secret stays in use until Cloudflare has the new one. Finish it under Sign-in from outside. If the old one may be known to somebody else, remove the app.",
			href: "/settings/sign-in-outside",
		},
	];
}

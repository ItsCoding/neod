import {
	CLOUDFLARE_DECIDES,
	NeoError,
	escapeUnsafeNameChars as printable,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { keptAtCloudflare } from "../app-login/public/cf-method.js";
import { checkPublicName } from "../app-login/public/check.js";
import {
	createOidcClients,
	isCloudflare,
} from "../app-login/public/clients.js";
import { createProviderKeys } from "../app-login/public/keys.js";
import {
	confirmOwnerPasskeys,
	ownerRestoredAt,
} from "../app-login/public/passkeys.js";
import { createRecords } from "../app-login/public/records.js";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { appPerson, publicHostname } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";

// `neo app-login provider …`: the sign-in from outside, as root on the server. What gives something away is refused while the
// feature is off; what takes away always works.

export type ProviderCommand =
	| {
			action:
				| "show"
				| "check"
				| "client-list"
				| "passkey-list"
				| "passkey-confirm";
	  }
	| { action: "rotate-key"; now: boolean }
	| { action: "client-add"; name: string; redirectUris: string[] }
	| { action: "client-add-cloudflare"; team: string }
	| { action: "client-remove" | "client-secret"; id: string }
	| { action: "client-give" | "client-take"; id: string; short: string }
	| { action: "signout"; short: string }
	| { action: "passkey-remove"; id: string };

export const PROVIDER_USAGE =
	"app-login provider show | app-login provider check | app-login provider client list | app-login provider client add <name> --redirect <url> [--redirect <url>] | app-login provider client add-cloudflare <team name> | app-login provider client remove|secret <id> | app-login provider client give|take <id> <short name> | app-login provider passkey list|confirm | app-login provider passkey remove <id> | app-login provider signout <short name> | app-login provider rotate-key [--now]";

/** Null: not one of the forms. */
export function parseProvider(rest: string[]): ProviderCommand | null {
	const [word, ...args] = rest;
	if (word === "show" || word === "check")
		return args.length === 0 ? { action: word } : null;
	if (word === "rotate-key") {
		if (args.length === 0) return { action: word, now: false };
		return args.length === 1 && args[0] === "--now"
			? { action: word, now: true }
			: null;
	}
	if (word === "signout") {
		const [short] = args;
		return short !== undefined && args.length === 1
			? { action: word, short }
			: null;
	}
	if (word === "passkey") {
		const [action, id] = args;
		if ((action === "list" || action === "confirm") && args.length === 1)
			return { action: `passkey-${action}` };
		return action === "remove" && id !== undefined && args.length === 2
			? { action: "passkey-remove", id }
			: null;
	}
	if (word !== "client") return null;
	const [action, first, second, ...more] = args;
	if (action === "list")
		return args.length === 1 ? { action: "client-list" } : null;
	if (first === undefined) return null;
	if (action === "add") {
		const redirectUris: string[] = [];
		const flags = args.slice(2);
		if (flags.length === 0 || flags.length % 2 !== 0) return null;
		for (let i = 0; i < flags.length; i += 2) {
			if (flags[i] !== "--redirect") return null;
			redirectUris.push(flags[i + 1] as string);
		}
		return { action: "client-add", name: first, redirectUris };
	}
	if (action === "add-cloudflare")
		return args.length === 2
			? { action: "client-add-cloudflare", team: first }
			: null;
	if (action === "remove" || action === "secret")
		return args.length === 2 ? { action: `client-${action}`, id: first } : null;
	if (action === "give" || action === "take")
		return second !== undefined && more.length === 0
			? { action: `client-${action}`, id: first, short: second }
			: null;
	return null;
}

/** What gives access or a secret away. */
const GIVES: ReadonlySet<ProviderCommand["action"]> = new Set([
	"client-add",
	"client-add-cloudflare",
	"client-secret",
	"client-give",
	"rotate-key",
	"passkey-confirm",
]);
/** What cannot be done without the key file. */
export const needsSecretKey = (command: ProviderCommand): boolean =>
	GIVES.has(command.action) &&
	command.action !== "client-give" &&
	command.action !== "passkey-confirm";

/** The public name as the Cloudflare side stored it; null while there is none. */
function signInName(db: Db): string | null {
	const row = db
		.select({ hostname: publicHostname.hostname })
		.from(publicHostname)
		.where(
			and(
				eq(publicHostname.kind, "signin"),
				eq(publicHostname.enabled, true),
				eq(publicHostname.dnsState, "ok"),
			),
		)
		.get();
	return row?.hostname ?? null;
}

const NOT_PUBLISHED =
	"not published (publish it in the panel; it needs the Cloudflare tunnel)";

/** What answers at the public name, seen from this server. False: not as it should. */
async function check(
	name: string,
	io: { out(line: string): void; err(line: string): void },
): Promise<boolean> {
	const found = await checkPublicName(name);
	for (const line of found.answered) io.out(line);
	if (found.problem) io.err(found.problem);
	return found.ok;
}

/** `done` and `failed` are the exit codes of the command line. */
export async function providerCommand(
	db: Db,
	now: () => number,
	command: ProviderCommand,
	features: readonly string[],
	dataKey: Buffer | undefined,
	io: { out(line: string): void; err(line: string): void },
	exit: { done: number; failed: number },
): Promise<number> {
	const on =
		features.includes("app-login") && features.includes("app-login.provider");
	if (!on) {
		io.err(
			"The sign-in from outside is switched off: add app-login.provider to NEO_FEATURES (and app-login) and restart neod.",
		);
		if (GIVES.has(command.action)) {
			io.err("Nothing was changed.");
			return exit.failed;
		}
	}
	const actor = "cli";
	const by = { actor };
	const secrets = new SecretStore(db, dataKey, now);
	const records = createRecords(db, now);
	const clients = createOidcClients(db, secrets, now, records);
	const people = () =>
		db
			.select({
				id: appPerson.id,
				shortName: appPerson.shortName,
				kind: appPerson.kind,
			})
			.from(appPerson)
			.all();
	const personOfShort = (short: string) => {
		const found = people().find((p) => p.shortName === short);
		if (!found) throw new NeoError("NOT_FOUND", `There is no person ${short}.`);
		return found;
	};
	const owner = () => people().find((p) => p.kind === "owner")?.id ?? "";
	const passkeys = createGuestPasskeys(db, {
		now,
		rpId: () => null,
		origin: () => null,
		kinds: ["owner"],
	});
	const secretSaid = (secret: string) => {
		io.out(`secret: ${secret}`);
		io.out("The secret is shown this once: put it into the app now.");
	};
	const name = signInName(db);

	switch (command.action) {
		case "show": {
			io.out(`Name: ${name ?? NOT_PUBLISHED}`);
			if (name)
				for (const [label, path] of [
					["Authorize", "authorize"],
					["Token", "token"],
					["Keys", "jwks"],
				])
					io.out(`${label}: https://${name}/${path}`);
			io.out(`Apps: ${clients.list().length} (app-login provider client list)`);
			io.out(`Outside passkeys of the owner: ${passkeys.list(owner()).length}`);
			return exit.done;
		}
		case "check": {
			if (!name) {
				io.err(`There is nothing to check: the name is ${NOT_PUBLISHED}.`);
				return exit.failed;
			}
			return (await check(name, io)) ? exit.done : exit.failed;
		}
		case "client-list": {
			const apps = clients.list();
			if (apps.length === 0) io.out("There are no apps.");
			const shortOf = new Map(people().map((p) => [p.id, p.shortName]));
			for (const app of apps)
				io.out(
					[
						app.id,
						printable(app.name),
						app.redirectUris.join(" "),
						`guests: ${app.people.map((id) => shortOf.get(id) ?? id).join(", ") || "none"}`,
					].join("  "),
				);
			return exit.done;
		}
		case "client-add": {
			const made = clients.add(
				{ name: command.name, redirectUris: command.redirectUris },
				by,
			);
			io.out(`id: ${made.id}`);
			secretSaid(made.secret);
			return exit.done;
		}
		case "client-add-cloudflare": {
			const made = clients.addCloudflare(command.team, by);
			io.out(`id: ${made.id}`);
			secretSaid(made.secret);
			io.out(CLOUDFLARE_DECIDES);
			return exit.done;
		}
		case "client-secret":
			if (keptAtCloudflare(db, command.id)) {
				io.err(
					"neod keeps this app's secret at Cloudflare too: use New secret on Settings > Sign-in from outside. Nothing was changed.",
				);
				return exit.failed;
			}
			secretSaid(clients.newSecret(command.id, by));
			return exit.done;
		case "client-remove": {
			const kept = keptAtCloudflare(db, command.id);
			clients.remove(command.id, by);
			io.out("The app is removed, and what was open at it has ended.");
			if (kept)
				io.out(
					"The login method neod made at Cloudflare is still there: remove it on Settings > Sign-in from outside, or at Cloudflare.",
				);
			return exit.done;
		}
		case "client-give":
			clients.give(command.id, personOfShort(command.short).id, by);
			io.out(`${command.short} may sign in to it from outside.`);
			if (
				isCloudflare(
					clients.list().find((a) => a.id === command.id)?.redirectUris ?? [],
				)
			)
				io.out(CLOUDFLARE_DECIDES);
			return exit.done;
		case "client-take":
			clients.take(command.id, personOfShort(command.short).id, by);
			io.out(`Taken from ${command.short}; what was open there has ended.`);
			return exit.done;
		case "signout": {
			const person = personOfShort(command.short);
			records.endFor(person.id);
			writeAudit(db, now(), {
				actor,
				action: "signin.signed-out",
				target: person.id,
			});
			io.out(
				`${command.short} is signed out of the sign-in from outside. A session an app or Cloudflare already gave lasts until it ends there.`,
			);
			return exit.done;
		}
		case "passkey-list": {
			const keys = passkeys.list(owner());
			if (keys.length === 0) io.out("The owner has no passkey for outside.");
			const restoredAt = ownerRestoredAt(db);
			for (const key of keys)
				io.out(
					`${key.id}  ${printable(key.name)}  added ${new Date(key.createdAt).toISOString()}${restoredAt !== null && key.createdAt <= restoredAt ? "  waits since a restore" : ""}`,
				);
			if (restoredAt !== null && keys.length > 0)
				io.out(
					"neod was restored: remove what you no longer have, then: sudo neo app-login provider passkey confirm",
				);
			return exit.done;
		}
		case "passkey-confirm":
			confirmOwnerPasskeys(db, now(), { actor });
			io.out("Every passkey listed works again.");
			return exit.done;
		case "passkey-remove":
			passkeys.remove(owner(), command.id, by, { keepOne: false });
			io.out("That passkey is removed.");
			return exit.done;
		case "rotate-key": {
			const made = await createProviderKeys(db, secrets, now).rotate(
				command.now,
				(kid) =>
					writeAudit(db, now(), {
						actor,
						action: "signin.key.rotated",
						detail: { kid, immediately: command.now },
					}),
			);
			io.out(
				made.signsFrom > now()
					? `A new key is listed now and signs from ${new Date(made.signsFrom).toISOString()}.`
					: "A new key signs now. The public sign-in takes it within 30 seconds; an app that keeps an old list of keys refuses sign-ins until it has fetched it again.",
			);
			return exit.done;
		}
	}
}

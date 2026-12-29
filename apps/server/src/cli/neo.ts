import { randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { DockerDriver, HelperClient, VmDriver } from "@neo/host";
import {
	escapeUnsafeNameChars,
	type GatewayRoute,
	internalHost,
	LOGIN_LABEL,
	NETWORK_LABELS,
	NeoError,
	ownerRefOf,
	ownerSlotOf,
	PersonEmail,
	panelHost,
	zoneOf,
} from "@neo/shared";
import Database from "better-sqlite3";
import { and, eq, isNull } from "drizzle-orm";
import { PRESET, writePolicy } from "../access/policy.js";
import { storedClient } from "../app-login/clients.js";
import { keepGone } from "../app-login/gone.js";
import {
	accessOf,
	awayOf,
	giveAccess,
	guestsWithAccess,
	shareable,
	takeAccess,
	takeAway,
} from "../app-login/guest-access.js";
import { createGuestPasskeys } from "../app-login/guest-passkeys.js";
import { createGuests } from "../app-login/guests.js";
import {
	createPassKeys,
	KEYS_PATH,
	PASS_KEY_TAIL_MS,
} from "../app-login/keys.js";
import { setOwnerDetails } from "../app-login/owner.js";
import { PASS_HEADER } from "../app-login/pass.js";
import { publicAudience } from "../app-login/public-names.js";
import {
	assertPublicNameAllowed,
	publicForAnyone,
	toldBesideAnyone,
} from "../app-login/public-rules.js";
import {
	heldOf,
	planTellApp,
	stateOfRow,
	toldFields,
} from "../app-login/public-tell.js";
import { identityHeld } from "../app-login/settings.js";
import {
	assertGuestIsNamed,
	assertMarkMayGo,
	assertNoGuestLeftNamelessByName,
	homePlace,
	toldAt,
	toldSentence,
} from "../app-login/told.js";
import { writeAudit } from "../auth/audit.js";
import { createDevices } from "../auth/devices.js";
import { clearPasswordlessFlag, createPasskeys } from "../auth/passkeys.js";
import { hashPassword, passwordProblem } from "../auth/password.js";
import {
	endSignInsForNewPassword,
	endTimedOutOnPurpose,
} from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { signEverybodyOut } from "../auth/sign-outs.js";
import { createSigninLimit } from "../auth/signin-limit.js";
import { clearTotp, createTotp } from "../auth/totp.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	appPerson,
	appPublic,
	owner,
	publicHostname,
	session,
	sshKey,
	stackExposure,
} from "../db/schema.js";
import { parseFeatureList } from "../feature-list.js";
import {
	forgetOtherNeod,
	markOtherNeod,
	otherNeodProblem,
	otherNeodsOf,
} from "../gateway/other-neod.js";
import { RouteStore } from "../gateway/routes.js";
import { readGatewaySettings, setGatewayLocked } from "../gateway/service.js";
import { encrypt } from "../secrets/cipher.js";
import { generateKeyFile, loadKeyFile } from "../secrets/keyfile.js";
import { unwrapWithRecovery, wrapKeyForRecovery } from "../secrets/recovery.js";
import { generateEd25519 } from "../secrets/sshkey.js";
import { SecretStore } from "../secrets/store.js";
import {
	addAlsoAt,
	parseAlsoAt,
	readAlsoAt,
	removeAlsoAt,
} from "../settings/also-at.js";
import type { DiskKeysDeps } from "./disk-keys.js";
import { EXIT } from "./exit.js";
import {
	needsSecretKey,
	PROVIDER_USAGE,
	type ProviderCommand,
	parseProvider,
	providerCommand,
} from "./provider.js";
import type { RestoreSelfDeps } from "./restore-self.js";
import type { WallCheckCliDeps } from "./wall-check.js";

const USAGE = `Usage: neo reset-password [--keep-devices] | disable-2fa | sessions revoke [<session-id>] | signin unlock | signin sign-out-database <file> | device list | device approve <code> | device approve --button | device revoke <id> | passkey list | passkey remove <id> | passkey only-off | setup-token | access reset | secrets init | secrets recover | keygen --default | gateway status | gateway unlock | gateway route-auth <label> none [--yes] | gateway other-neod <label> --host <name> [--yes] | gateway other-neod <label> off | gateway also-at <url> | gateway also-at off <url> | app-login show [--keys] | app-login owner --email <address|none> [--name <display name>] | app-login rotate-key [--now] | app-login public [<hostname> tell on|off [--nothing-else-reaches-it]] | app-login guest list | app-login guest add --name <name> --email <address> --short <short name> | app-login guest link|off|on|remove|undo <short name> | app-login guest give|take <short name> <label> | app-login guest passkey-remove <short name> <id> | ${PROVIDER_USAGE} | backups restore-self [--share <server>:/<export> --folder <folder> | --repo <path>] [--snapshot <id>] [--yes] | docker wall-check | disks list | disks repair | disks forget <disk1..disk8> [--yes] | disks docker [system|<disk1..disk8> [--yes]] | disks use-again <disk1..disk8> <partition> | disks recovery-key <disk1..disk8> [<volume id>] | disks header-backup <disk1..disk8> | disks read-header <copy> <new file>   (database: NEO_DB, default /var/lib/neo/neo.db; key file: NEO_SECRET_KEY, default /var/lib/neo/secret.key)`;
/**
 * A name from the database as one safe field on the terminal: control, C1, separator and bidi characters (and the tab that splits the
 * columns) print as `\u{hex}`, so a name cannot act on the terminal or make a line read differently from what it is.
 */
const printable = escapeUnsafeNameChars;

const DEFAULT_SECRET_KEY = "/var/lib/neo/secret.key";
const DEFAULT_DB = "/var/lib/neo/neo.db";
const ACTOR = "cli";
const DEFAULT_KEY_NAME = "id_neo_ed25519";
// The marker comment of neo's authorized_keys line. Stage 60 writes it itself (whatever comment the key carries), and
// uninstall and verify.sh find the line by it.
const KEY_COMMENT = "neo-terminal";

export { EXIT };

export interface CliIo {
	out(line: string): void;
	err(line: string): void;
	/** One line, the new password. Not echoed while it is typed on a terminal, and never part of argv. */
	readPassword(): Promise<string>;
	/** One line, the recovery code. Same rules as the password: no echo on a terminal, never part of argv. */
	readRecoveryCode(): Promise<string>;
	/** `backups restore-self`: one line, the repository password. Same rules: no echo on a terminal, never part of argv. */
	readRepoPassword?(): Promise<string>;
	/** `disks use-again` and `disks recovery-key`: one line, asked for with that label. Same rules. */
	readSecret?(label: string): Promise<string>;
	/** `backups restore-self`: one line typed with echo (where the repository is). Absent without a terminal. */
	ask?(question: string): Promise<string>;
}

/** Reads one line. On a terminal it asks with `label` on `prompt` and does not echo what is typed. */
export async function readLine(
	input: NodeJS.ReadStream,
	prompt: NodeJS.WritableStream,
	label = "New password: ",
): Promise<string> {
	const tty = Boolean(input.isTTY);
	if (tty) prompt.write(label);
	// readline echoes to its output, so give it one that drops everything.
	const rl = createInterface({
		input,
		output: tty
			? new Writable({ write: (_chunk, _enc, done) => done() })
			: undefined,
		terminal: tty,
	});
	try {
		for await (const line of rl) return line;
		return "";
	} finally {
		rl.close();
		if (tty) prompt.write("\n");
	}
}

/**
 * Sets a new password, signs every session out, clears the sign-in waits, forgets the approved devices (`keepDevices` keeps
 * them) and removes what signs the owner in from outside. Returns false when there is no owner yet.
 */
export async function resetPassword(
	db: Db,
	now: number,
	password: string,
	opts: { keepDevices?: boolean } = {},
): Promise<boolean> {
	const problem = passwordProblem(password);
	if (problem) throw new Error(problem);
	const passwordHash = await hashPassword(password);
	return db.$client.transaction(() => {
		const changed = db.update(owner).set({ passwordHash }).run().changes;
		if (changed === 0) return false;
		const devices = createDevices(db, () => now);
		endSignInsForNewPassword(db, now, { requests: devices });
		if (!opts.keepDevices)
			for (const d of devices.list()) devices.revoke(d.id, { actor: ACTOR });
		// Resetting the password over SSH means the owner wants to use it: passwordless goes off (D14). The passkeys stay.
		clearPasswordlessFlag(db, now);
		writeAudit(db, now, { actor: ACTOR, action: "reset-password" });
		return true;
	})();
}

/** Removes the second factor. Returns false when there is no owner. */
export function disableTwoFactor(db: Db, now: number): boolean {
	return db.$client.transaction(() => {
		if (!clearTotp(db, now, "cli")) return false;
		writeAudit(db, now, { actor: ACTOR, action: "disable-2fa" });
		return true;
	})();
}

/**
 * Revokes one session, or all of them without an id. Returns how many live ones were revoked. Those that had already timed out are
 * ended on purpose too (not counted): a run that went on under another session stops.
 */
export function revokeSessions(db: Db, now: number, id?: string): number {
	return db.$client.transaction(() => {
		const active = isNull(session.revokedAt);
		const changed = db
			.update(session)
			.set({ revokedAt: now, endedBy: "revoked" })
			.where(id === undefined ? active : and(active, eq(session.id, id)))
			.run().changes;
		endTimedOutOnPurpose(db, id === undefined ? undefined : eq(session.id, id));
		writeAudit(db, now, {
			actor: ACTOR,
			action: "sessions.revoke",
			target: id ?? "all",
		});
		return changed;
	})();
}

/**
 * Makes the data key and its recovery blob (`<key>.recovery`) when the key does not exist yet, and returns the recovery code.
 * Returns undefined, and writes nothing, when the key is already there (it is still checked: it must not be readable by
 * group or other). The key appears under its final name only after the blob is on disk, so a crash in between leaves no
 * key without a recovery blob.
 */
export function initSecrets(
	keyPath: string,
	dbPath: string,
): string | undefined {
	if (existsSync(keyPath)) {
		loadKeyFile(keyPath);
		return undefined;
	}
	// A new key would make every secret sealed with the lost one unreadable, and replace the blob that can still open it.
	if (existsSync(`${keyPath}.recovery`) || hasSealedKeys(dbPath)) {
		throw new Error(
			"secret.key is missing but sealed secrets exist: restore secret.key from backup, or run `sudo neo secrets recover` (it asks for the recovery code; it is not taken from the command line). If the very first install was interrupted before it printed a recovery code (no ssh key in the database yet), delete secret.key.recovery and run the installer again",
		);
	}
	const staging = `${keyPath}.new`;
	rmSync(staging, { force: true });
	generateKeyFile(staging);
	try {
		const { recoveryCode, blob } = wrapKeyForRecovery(loadKeyFile(staging));
		writeFileSync(`${keyPath}.recovery`, `${blob}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		linkSync(staging, keyPath);
		return recoveryCode;
	} finally {
		rmSync(staging, { force: true });
	}
}

/** True when the database is there and holds an ssh_key row (its private half is sealed with the data key). */
function hasSealedKeys(dbPath: string): boolean {
	if (!existsSync(dbPath)) return false;
	const client = new Database(dbPath, { readonly: true, fileMustExist: true });
	try {
		const table = client
			.prepare(
				"select 1 from sqlite_master where type = 'table' and name = 'ssh_key'",
			)
			.get();
		return (
			table !== undefined &&
			client.prepare("select 1 from ssh_key").get() !== undefined
		);
	} finally {
		client.close();
	}
}

/**
 * Writes `secret.key` back from `<key>.recovery` and the recovery code. Refuses when the key exists, and a wrong code
 * writes nothing. The blob stays.
 */
export function recoverSecrets(keyPath: string, recoveryCode: string): void {
	if (existsSync(keyPath)) {
		throw new Error(`${keyPath} exists; there is nothing to recover`);
	}
	const blobPath = `${keyPath}.recovery`;
	if (!existsSync(blobPath)) {
		throw new Error(
			`${blobPath} is missing: restore it from backup, it holds the key the recovery code opens`,
		);
	}
	const key = unwrapWithRecovery(
		readFileSync(blobPath, "utf8").trim(),
		recoveryCode,
	);
	const staging = `${keyPath}.new`;
	rmSync(staging, { force: true });
	try {
		writeFileSync(staging, `${key.toString("hex")}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		linkSync(staging, keyPath);
	} finally {
		rmSync(staging, { force: true });
	}
}

/**
 * The public half of the default SSH key (the one neo logs in to the host with). Makes the key when there is none: the
 * private half is sealed with the data key, bound to the key name, and never leaves the database. An existing default
 * key is returned as it is, nothing is created.
 */
export function ensureDefaultSshKey(
	db: Db,
	dataKey: Buffer,
	now: number,
): { publicKey: string; fingerprint: string } {
	return db.$client
		.transaction(() => {
			const existing = db
				.select()
				.from(sshKey)
				.where(eq(sshKey.isDefault, true))
				.get();
			if (existing) return existing;
			const generated = generateEd25519(KEY_COMMENT);
			// The name is unique; a key the owner imported under it must not stop the default key from being made.
			const taken = new Set(
				db
					.select({ name: sshKey.name })
					.from(sshKey)
					.all()
					.map((r) => r.name),
			);
			let name = DEFAULT_KEY_NAME;
			for (let n = 2; taken.has(name); n++) name = `${DEFAULT_KEY_NAME}_${n}`;
			const row = {
				id: randomUUID(),
				name,
				publicKey: generated.publicKey,
				privateKeyEnc: encrypt(dataKey, generated.privateKey, name),
				fingerprint: generated.fingerprint,
				isDefault: true,
				createdAt: now,
			};
			db.insert(sshKey).values(row).run();
			writeAudit(db, now, {
				actor: ACTOR,
				action: "ssh-key.created",
				target: name,
			});
			return row;
		})
		.immediate();
}

/** `gateway route-auth <label> none`: opens one address, and says what it asked before. */
function openAddress(
	db: Db,
	now: number,
	label: string,
	yes: boolean,
	io: CliIo,
): number {
	const routes = new RouteStore(db, () => now);
	const route = routes.list().find((r) => r.label === label);
	// a stack keeps the choice in its own row too, and alone while the name is switched off
	const name = db
		.select()
		.from(stackExposure)
		.where(eq(stackExposure.label, label))
		.get();
	const was = route?.auth ?? name?.auth;
	if (was === undefined) {
		io.err(`There is no address named ${printable(label)}.`);
		return EXIT.failed;
	}
	if (route?.owner.kind === "vscode") {
		io.err("The VS Code server is only reachable through the neod desktop.");
		return EXIT.failed;
	}
	if (was === "none" && (name?.auth ?? "none") === "none") {
		io.out(`${label}: already none; nothing to do.`);
		return EXIT.done;
	}
	// open, it names nobody: where that reaches an app that is told who is there, the owner says so
	const owner =
		route?.owner ??
		(name
			? ({ kind: "stack", id: name.stackId, slot: name.id } as const)
			: undefined);
	if (!yes && owner) {
		const tells = storedClient(db, owner)?.policy.tellApp === true;
		const told = toldAt(
			db,
			routes.list(),
			homePlace(db, { owner, upstream: route?.upstream }),
			{ owner },
		);
		const warning = tells
			? `${label} tells its app who signed in. Open, it tells nobody, and the app may treat a visitor as its owner.`
			: told
				? `${toldSentence(told, label)}.`
				: null;
		if (warning !== null) {
			io.err(warning);
			io.err("To open it all the same, run the command again with --yes.");
			return EXIT.failed;
		}
	}
	if (name)
		db.update(stackExposure)
			.set({ auth: "none", updatedAt: now })
			.where(eq(stackExposure.id, name.id))
			.run();
	if (route) routes.setAuth(route.id, "none", { widen: true });
	writeAudit(db, now, {
		actor: ACTOR,
		action: `gateway.route.auth none (was ${was})`,
		target: label,
	});
	io.out(
		`${label}: was ${was}, now none. Anyone who reaches the address gets in without a sign-in by neod.`,
	);
	return EXIT.done;
}

type AppLoginCommand =
	| { sub: "show"; keys: boolean }
	| { sub: "owner"; email: string; name: string | undefined }
	| { sub: "rotate-key"; now: boolean }
	| { sub: "public"; tell: PublicTell | null }
	| { sub: "guest"; action: "list" }
	| {
			sub: "guest";
			action: "add";
			name: string;
			email: string;
			shortName: string;
	  }
	| {
			sub: "guest";
			action: "link" | "off" | "on" | "remove" | "undo";
			short: string;
	  }
	| { sub: "guest"; action: "give" | "take"; short: string; label: string }
	| { sub: "guest"; action: "passkey-remove"; short: string; passkey: string }
	| { sub: "provider"; command: ProviderCommand };

interface PublicTell {
	hostname: string;
	on: boolean;
	/** `--nothing-else-reaches-it`: the owner's word where neod cannot see what else reaches the app. */
	confirmed: boolean;
}

/** Null: not one of the forms. */
function parseAppLogin(
	sub: string | undefined,
	rest: string[],
): AppLoginCommand | null {
	const flag = (name: string) =>
		rest.length === 0 ? false : rest.length === 1 && rest[0] === name;
	if (sub === "show") {
		const keys = flag("--keys");
		return keys || rest.length === 0 ? { sub, keys } : null;
	}
	if (sub === "rotate-key") {
		const now = flag("--now");
		return now || rest.length === 0 ? { sub, now } : null;
	}
	if (sub === "public") {
		if (rest.length === 0) return { sub, tell: null };
		const [hostname = "", word, state, ...more] = rest;
		if (word !== "tell" || (state !== "on" && state !== "off")) return null;
		const confirmed =
			state === "on" &&
			more.length === 1 &&
			more[0] === "--nothing-else-reaches-it";
		if (more.length > 0 && !confirmed) return null;
		return { sub, tell: { hostname, on: state === "on", confirmed } };
	}
	if (sub === "guest") return parseGuest(rest);
	if (sub === "provider") {
		const command = parseProvider(rest);
		return command ? { sub, command } : null;
	}
	if (sub !== "owner") return null;
	const given = flags(rest, ["--email", "--name"]);
	const email = given?.get("--email");
	return email === undefined
		? null
		: { sub, email, name: given?.get("--name") };
}

/** `--a x --b y`: every flag one of `names` and given once; null otherwise. */
function flags(rest: string[], names: string[]): Map<string, string> | null {
	if (rest.length % 2 !== 0) return null;
	const given = new Map<string, string>();
	for (let i = 0; i < rest.length; i += 2) {
		const name = rest[i] as string;
		if (!names.includes(name) || given.has(name)) return null;
		given.set(name, rest[i + 1] as string);
	}
	return given;
}

function parseGuest(rest: string[]): AppLoginCommand | null {
	const [action, ...args] = rest;
	const sub = "guest" as const;
	const [short, label] = args;
	if (action === "list") return args.length === 0 ? { sub, action } : null;
	if (action === "add") {
		const given = flags(args, ["--name", "--email", "--short"]);
		const name = given?.get("--name");
		const email = given?.get("--email");
		const shortName = given?.get("--short");
		return name === undefined || email === undefined || shortName === undefined
			? null
			: { sub, action, name, email, shortName };
	}
	if (
		action === "link" ||
		action === "off" ||
		action === "on" ||
		action === "remove" ||
		action === "undo"
	)
		return short !== undefined && args.length === 1
			? { sub, action, short }
			: null;
	if (action === "give" || action === "take")
		return short !== undefined && label !== undefined && args.length === 2
			? { sub, action, short, label }
			: null;
	if (action === "passkey-remove")
		return short !== undefined && label !== undefined && args.length === 2
			? { sub, action, short, passkey: label }
			: null;
	return null;
}

type GuestCommand = Extract<AppLoginCommand, { sub: "guest" }>;

/** What a guest was given, by name: the addresses there are now, then those that are switched off. */
const givenTo = (db: Db, personId: string, routes: GatewayRoute[]): string =>
	[
		...accessOf(db, personId, routes).map((route) => route.label),
		...awayOf(db, personId, routes).map(
			(right) => `${printable(right.name)} (switched off)`,
		),
	].join(", ");

/** `app-login guest …`: what the panel does with guests, as root and without a password. */
function guestCommand(
	db: Db,
	now: () => number,
	command: GuestCommand,
	io: CliIo,
): number {
	// the command line runs as root: the list takes the database's owner
	const guests = createGuests(db, now, keepGone(db, io.err));
	const by = { actor: ACTOR };
	const names = readGatewaySettings(db).names;
	const routes = shareable(new RouteStore(db, now).list());
	if (command.action === "list") {
		const all = guests.list();
		if (all.length === 0) io.out("There are no guests.");
		for (const guest of all) {
			io.out(
				[
					guest.shortName,
					guest.state,
					guest.email,
					printable(guest.displayName),
					`apps: ${givenTo(db, guest.id, routes) || "none"}`,
					...(guest.inviteUntil === null
						? []
						: [`link open until ${new Date(guest.inviteUntil).toISOString()}`]),
					...(guest.fromBackup ? ["passkeys as in the backup"] : []),
				].join("  "),
			);
		}
		return EXIT.done;
	}
	/** Prints an invitation's link; the one time it can be read. */
	const link = (name: string, made: { secret: string; expiresAt: number }) => {
		if (!names) return;
		io.out(
			`Send this link to ${printable(name)}. It works once, until ${new Date(made.expiresAt).toISOString()}:`,
		);
		io.out(`https://${internalHost(LOGIN_LABEL, names)}/invite#${made.secret}`);
	};
	const needsNames = () => {
		if (names) return false;
		io.err(
			"The gateway has no names yet, so there is no address to invite to.",
		);
		return true;
	};
	if (command.action === "add") {
		if (needsNames()) return EXIT.failed;
		const made = guests.add(command, by);
		link(command.name, made);
		return EXIT.done;
	}
	const guest = guests.list().find((g) => g.shortName === command.short);
	if (!guest) {
		io.err(`There is no guest ${command.short}.`);
		return EXIT.failed;
	}
	if (command.action === "link") {
		if (needsNames()) return EXIT.failed;
		link(guest.displayName, guests.newLink(guest.id, by));
		return EXIT.done;
	}
	const passkeys = createGuestPasskeys(db, {
		now,
		rpId: () => names?.base ?? null,
		origin: () => null,
	});
	if (command.action === "passkey-remove") {
		passkeys.remove(guest.id, command.passkey, by, { keepOne: false });
		io.out(`That passkey of ${guest.shortName} is removed.`);
		return EXIT.done;
	}
	if (command.action === "give" || command.action === "take") {
		const { label } = command;
		const route = routes.find((r) => r.label === label);
		if (command.action === "give") {
			if (!route) {
				io.err(`There is no address ${label} that a guest can have.`);
				return EXIT.failed;
			}
			assertGuestIsNamed(db, routes, route, false);
			giveAccess(db, now(), guest.id, route, by);
			io.out(`${guest.shortName} may open ${route.label}.`);
			return EXIT.done;
		}
		// a name can stand for two rights: on the address that has it now, and on one that is switched off, which has no
		// route and opens again when its name does
		const here = route ? accessOf(db, guest.id, [route]).length > 0 : false;
		const away = awayOf(db, guest.id, routes).filter((r) => r.name === label);
		if (!here && away.length === 0) {
			const has = givenTo(db, guest.id, routes);
			io.err(
				`${guest.shortName} was not given ${label}, so nothing was taken. Given: ${has || "nothing"}.`,
			);
			return EXIT.failed;
		}
		if (route && here) takeAccess(db, now(), guest.id, route, by);
		for (const right of away)
			takeAway(db, now(), guest.id, right.key, routes, by);
		io.out(`${label} is taken from ${guest.shortName}.`);
		return EXIT.done;
	}
	let fromBackup = false;
	if (command.action === "off") guests.switchOff(guest.id, by);
	else if (command.action === "on") {
		// what the guest still has counts as giving it now does
		for (const route of accessOf(db, guest.id, routes))
			assertGuestIsNamed(db, routes, route, true);
		fromBackup = guests.switchOn(guest.id, by).fromBackup;
	} else if (command.action === "remove") guests.remove(guest.id, by);
	else guests.undo(guest.id, by);
	io.out(`${guest.shortName}: ${guests.get(guest.id)?.state}`);
	if (command.action === "off" || command.action === "remove")
		io.out(
			"Switching someone off stops new sign-ins at once. A session that Cloudflare or an app already gave them lasts until it ends there: revoke it there as well (Cloudflare: Zero Trust, Users, Revoke).",
		);
	const kept = fromBackup ? passkeys.list(guest.id) : [];
	if (kept.length > 0) {
		io.out(
			`neod was restored: these passkeys of ${guest.shortName} are as they were in the backup, so one you removed after it works again.`,
		);
		for (const key of kept)
			io.out(
				`  ${key.id}  ${printable(key.name)}  added ${new Date(key.createdAt).toISOString()}`,
			);
		io.out(
			`Remove one: sudo neo app-login guest passkey-remove ${guest.shortName} <id>`,
		);
	}
	return EXIT.done;
}

/** `app-login owner`: what apps are told about the owner besides the short name. Returns the exit code. */
function ownerCommand(
	db: Db,
	now: number,
	input: { email: string; name: string | undefined },
	io: CliIo,
): number {
	const none = input.email === "none";
	if (!none && !PersonEmail.safeParse(input.email).success) {
		io.err("That is not an e-mail address. To remove it: --email none");
		return EXIT.failed;
	}
	try {
		setOwnerDetails(
			db,
			now,
			{ email: none ? null : input.email, displayName: input.name },
			{ actor: ACTOR },
		);
	} catch (error) {
		if (!(error instanceof NeoError)) throw error;
		io.err(error.message);
		return EXIT.failed;
	}
	io.out(none ? "Apps are told no e-mail address." : "Saved.");
	return EXIT.done;
}

/** The public names of stacks and machines behind Cloudflare Access. */
function namesBehindAccess(db: Db) {
	return db
		.select()
		.from(publicHostname)
		.all()
		.filter(
			(row) =>
				(row.kind === "stack" || row.kind === "machine") &&
				stateOfRow(db, row).mode === "access",
		)
		.sort((a, b) => a.hostname.localeCompare(b.hostname));
}

/** One line about a public name: its audience and whether its app is told. */
function publicLine(
	db: Db,
	now: () => number,
	row: typeof publicHostname.$inferSelect,
): string {
	const { tellApp, held } = toldFields(db, row);
	if (!tellApp) return `${printable(row.hostname)}\tnot told`;
	const audience = publicAudience(db, new RouteStore(db, now).list(), row);
	const state = !held
		? "told"
		: held === "direct-port"
			? "held (direct port)"
			: "held (not confirmed that only neod reaches it)";
	return `${printable(row.hostname)}\taudience ${audience}\t${state}`;
}

/** `app-login public …`: which public names tell their app who signed in. */
function publicNames(
	db: Db,
	now: () => number,
	tell: PublicTell | null,
	io: CliIo,
): number {
	if (!tell) {
		const rows = namesBehindAccess(db);
		if (rows.length === 0)
			io.out(
				"No public name of a stack or machine is behind Cloudflare Access.",
			);
		for (const row of rows) io.out(publicLine(db, now, row));
		return EXIT.done;
	}
	return db.$client.transaction(() => {
		const row = db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.hostname, tell.hostname.toLowerCase()))
			.get();
		if (!row || (row.kind !== "stack" && row.kind !== "machine")) {
			io.err("No such public name of a stack or machine.");
			return EXIT.failed;
		}
		const before = stateOfRow(db, row);
		const after = { ...before, tellApp: tell.on };
		let values: ReturnType<typeof planTellApp>;
		try {
			// (switching it on or off opens nothing, so no home address is asked about)
			assertPublicNameAllowed(db, [], after, before);
			assertNoGuestLeftNamelessByName(
				db,
				new RouteStore(db, now).list(),
				before,
				after,
			);
			values = planTellApp(db, after, tell.on, tell.confirmed);
		} catch (error) {
			if (!(error instanceof NeoError)) throw error;
			io.err(error.message);
			if (tell.on && heldOf(db, before)?.reason === "unconfirmed")
				io.err("To say that only neod reaches it: --nothing-else-reaches-it");
			return EXIT.failed;
		}
		db.insert(appPublic)
			.values({ hostnameId: row.id, ...values })
			.onConflictDoUpdate({ target: appPublic.hostnameId, set: values })
			.run();
		writeAudit(db, now(), {
			actor: ACTOR,
			action: `app-login.public.changed ${tell.on ? "on" : "off"}`,
			target: row.id,
		});
		io.out(publicLine(db, now, row));
		return EXIT.done;
	})();
}

/** `app-login show`: what somebody who sets up an app needs to know. */
function showAppLogin(db: Db, now: () => number, io: CliIo): number {
	const names = readGatewaySettings(db).names;
	if (!names) {
		io.err("The gateway is not set up, so there is no sign-in address.");
		return EXIT.failed;
	}
	const issuer = `https://${internalHost(LOGIN_LABEL, names)}`;
	const person = db
		.select()
		.from(appPerson)
		.where(eq(appPerson.kind, "owner"))
		.get();
	io.out(`issuer:\t${issuer}`);
	io.out(`keys:\t${issuer}${KEYS_PATH}`);
	io.out(`header:\t${PASS_HEADER}`);
	if (person)
		io.out(
			`owner:\t${printable(person.shortName)}\t${person.email ? printable(person.email) : "no e-mail set"}\t${printable(person.displayName || person.shortName)}`,
		);
	const addresses = new RouteStore(db, now)
		.list()
		.filter((r) => r.auth === "login");
	if (addresses.length === 0) io.out("No address asks for the sign-in.");
	for (const route of addresses) {
		const client = storedClient(db, route.owner);
		if (!client?.enabled) {
			io.out(`${printable(route.label)}\tno rules: closed`);
			continue;
		}
		const held = identityHeld(db, route.owner, client);
		const told = !client.policy.tellApp
			? "not told"
			: !held
				? "told"
				: held.reason === "direct-port"
					? `held (direct port ${held.ports.join(", ")})`
					: "held (ports not confirmed)";
		io.out(`${printable(route.label)}\taudience ${client.id}\t${told}`);
	}
	for (const row of namesBehindAccess(db))
		if (toldFields(db, row).tellApp) io.out(publicLine(db, now, row));
	return EXIT.done;
}

/** `app-login …`. The key file is read only to make a key: the public list needs none. */
async function appLogin(
	command: AppLoginCommand,
	env: NodeJS.ProcessEnv,
	io: CliIo,
	now: () => number,
): Promise<number> {
	let db: Db | undefined;
	try {
		// the key first: without it nothing is changed, not even the database
		const dataKey =
			command.sub === "rotate-key" ||
			(command.sub === "provider" && needsSecretKey(command.command))
				? loadKeyFile(env.NEO_SECRET_KEY ?? DEFAULT_SECRET_KEY)
				: undefined;
		db = openDb(env.NEO_DB ?? DEFAULT_DB);
		runMigrations(db);
		// The commands work either way. As neod reads it at its start; on stderr, so that the key list stays readable.
		const listed = parseFeatureList(env.NEO_FEATURES ?? "home").features;
		if (!listed.includes("app-login"))
			io.err(
				"Sign-in to apps is switched off, so no app is told anything: add app-login to NEO_FEATURES and restart neod.",
			);
		if (command.sub === "owner") return ownerCommand(db, now(), command, io);
		if (command.sub === "public") {
			// switched on while neod does not ask anything, the name would close at some later time
			if (command.tell?.on && !listed.includes("app-login")) {
				io.err("Nothing was changed.");
				return EXIT.failed;
			}
			return publicNames(db, now, command.tell, io);
		}
		if (command.sub === "provider")
			return await providerCommand(
				db,
				now,
				command.command,
				listed,
				dataKey,
				io,
				EXIT,
			);
		if (command.sub === "guest") {
			// with sign-in off the command line takes access away and gives none
			const takes = ["list", "take", "off", "remove", "passkey-remove"];
			if (!takes.includes(command.action) && !listed.includes("app-login")) {
				io.err("Nothing was changed.");
				return EXIT.failed;
			}
			return guestCommand(db, now, command, io);
		}
		const keys = createPassKeys(db, new SecretStore(db, dataKey, now), now);
		if (command.sub === "show") {
			if (!command.keys) return showAppLogin(db, now, io);
			const list = keys.published();
			io.out(JSON.stringify(list));
			if (list.keys.length === 0)
				io.err(
					"There is no key yet: neod makes one at the first sign-in. To make it now: sudo neo app-login rotate-key",
				);
			const leaves = keys.retiring();
			if (leaves !== null)
				io.err(
					`A key on this list leaves it at ${new Date(leaves).toISOString()}: copy the list again then.`,
				);
			return EXIT.done;
		}
		const open = db;
		const made = await keys.rotate(command.now, (kid) =>
			writeAudit(open, now(), {
				actor: ACTOR,
				action: "app-login.key.rotated",
				detail: { kid, immediately: command.now },
			}),
		);
		io.out(
			made.signsFrom > now()
				? `A new key is listed now and signs from ${new Date(made.signsFrom).toISOString()}.`
				: "A new key signs from now.",
		);
		// the one that signed until now is the last to leave, whatever else is still on its way out
		const leaves =
			keys.retiring() === null ? null : made.signsFrom + PASS_KEY_TAIL_MS;
		if (command.now)
			io.out(
				"The old keys are gone from the list. An app goes on accepting what they signed until it has the new list: give a copied list to every app now (sudo neo app-login show --keys). An app that fetches the list has it when it next fetches: the example within ten minutes, another app may keep its list for up to an hour. Restart an app to make it fetch now.",
			);
		else if (leaves === null)
			io.out(
				"An app with a copied list needs it now: sudo neo app-login show --keys",
			);
		else
			io.out(
				`An app with a copied list needs it within the hour, and once more after ${new Date(leaves).toISOString()}, when the old key leaves: the list copied before still holds it. sudo neo app-login show --keys`,
			);
		return EXIT.done;
	} catch (error) {
		io.err(error instanceof Error ? error.message : "The command failed.");
		return EXIT.failed;
	} finally {
		db?.$client.close();
	}
}

/** `gateway other-neod`: marks an address as another neod that answers to `host`; without `host`, takes the mark away. */
function markAddress(
	db: Db,
	now: number,
	label: string,
	host: string | undefined,
	yes: boolean,
	io: CliIo,
): number {
	const route = new RouteStore(db, () => now)
		.list()
		.find((r) => r.label === label);
	const { names } = readGatewaySettings(db);
	if (!route || !names) {
		io.err(`There is no address named ${printable(label)}.`);
		return EXIT.failed;
	}
	const zone = zoneOf(names);
	if (host === undefined) {
		// without the mark it is an ordinary address again, and is checked as one
		if (otherNeodsOf(db, [route]).size > 0) {
			const open = publicForAnyone(db, route);
			if (
				open?.samePort &&
				route.auth !== "none" &&
				storedClient(db, route.owner)?.policy.tellApp
			)
				throw new NeoError("INVALID", toldBesideAnyone(open.host));
			assertMarkMayGo(db, new RouteStore(db, () => now).list(), route);
		}
		if (
			!forgetOtherNeod(
				db,
				route.owner.kind,
				ownerRefOf(route.owner),
				ownerSlotOf(route.owner),
			)
		) {
			io.out(`${label}: not marked; nothing to do.`);
			return EXIT.done;
		}
		writeAudit(db, now, {
			actor: ACTOR,
			action: "gateway.other-neod off",
			target: label,
		});
		// an address with sign-in says what it was built for, so neod can turn the old route away; any other goes on as it
		// was until Caddy has the new one
		io.out(
			route.auth === "login"
				? `${label}: no longer marked. Nobody gets in there until the gateway has loaded the change, within a minute.`
				: `${label}: no longer marked. Its sign-in cookies still pass until the gateway has loaded the change: within a minute, unless it cannot load (the panel's overview says so).`,
		);
		io.out(
			`On the other server, run: sudo neo gateway also-at off https://${label}.${zone}`,
		);
		return EXIT.done;
	}
	const problem = otherNeodProblem(route, host, zone);
	if (problem) {
		io.err(problem);
		return EXIT.failed;
	}
	if (!yes) {
		const warnings: string[] = [];
		if (storedClient(db, route.owner)?.policy.tellApp)
			warnings.push(
				`${label} tells its app who signed in. Marked as another neod it is told nothing: the app gets no name for anybody, guests included, while the panel still shows "Tell the app" as on. Another neod reads no such name; an ordinary app may take everybody without one for its owner.`,
			);
		const guests = guestsWithAccess(db, route.owner);
		if (guests > 0)
			warnings.push(
				`${guests === 1 ? "1 guest was" : `${guests} guests were`} given ${label}. Marked, they reach the other neod's own sign-in, which takes every visitor through this gateway for one on its home network and counts their wrong tries together.`,
			);
		if (warnings.length > 0) {
			for (const warning of warnings) io.err(warning);
			io.err("To mark it all the same, run the command again with --yes.");
			return EXIT.failed;
		}
	}
	markOtherNeod(db, now, route.owner, host);
	writeAudit(db, now, {
		actor: ACTOR,
		action: "gateway.other-neod on",
		target: label,
		detail: { host },
	});
	io.out(
		`${label}: marked as another neod. Within a minute its own sign-in cookies and headers pass to it, under the name ${host}.`,
	);
	io.out(
		`On that server, run: sudo neo gateway also-at https://${label}.${zone}`,
	);
	return EXIT.done;
}

/** `gateway also-at`: one more address, or one less, that this panel answers to. */
function alsoAt(
	db: Db,
	now: number,
	url: string,
	add: boolean,
	io: CliIo,
): number {
	const origin = parseAlsoAt(url);
	const changed = add
		? addAlsoAt(db, origin, now)
		: removeAlsoAt(db, origin, now);
	if (changed)
		writeAudit(db, now, {
			actor: ACTOR,
			action: `gateway.also-at ${add ? "add" : "remove"}`,
			target: origin,
		});
	io.out(
		add
			? `This panel also answers to ${origin}.`
			: changed
				? `This panel no longer answers to ${origin}.`
				: `${origin} was not one of this panel's addresses.`,
	);
	const { names } = readGatewaySettings(db);
	if (add)
		io.out(
			names
				? `On the server that publishes it: sudo neo gateway other-neod <label> --host ${panelHost(names)}`
				: "That server reaches this one through this gateway, which is not set up yet (Settings > Names & DNS).",
		);
	return EXIT.done;
}

/** Runs one command and returns the exit code. `env`, `io` and `now` are parameters so a test can drive it. */
export async function runNeo(
	argv: string[],
	env: NodeJS.ProcessEnv,
	io: CliIo,
	now: () => number = Date.now,
	extras: {
		restoreSelf?: RestoreSelfDeps;
		wallCheck?: WallCheckCliDeps;
		/** The root helper (`disks`); a test brings its own. */
		helper?: HelperClient;
		/** The machines of this server (`disks forget`); a test brings its own. */
		vm?: VmDriver;
		/** The containers of this server (`disks forget`); a test brings its own. */
		docker?: Pick<DockerDriver, "containers">;
		diskKeys?: DiskKeysDeps;
	} = {},
): Promise<number> {
	const [command, sub, ...rest] = argv;
	if (command === "docker" && sub === "wall-check" && rest.length === 0) {
		// its own program: it must not migrate the database, and it alone here needs Docker (cli/wall-check.ts)
		const { wallCheck } = await import("./wall-check.js");
		return wallCheck(env, io, extras.wallCheck);
	}
	if (command === "backups" && sub === "restore-self") {
		// root only, and its own program: it opens a repository, restores and swaps neo's data in place (cli/restore-self.ts)
		const { restoreSelf } = await import("./restore-self.js");
		return restoreSelf(
			rest,
			env,
			{
				out: io.out,
				err: io.err,
				readRepoPassword: io.readRepoPassword ?? io.readPassword,
				...(io.ask ? { ask: io.ask } : {}),
			},
			extras.restoreSelf,
		);
	}
	if (
		command === "disks" &&
		(sub === "use-again" || sub === "recovery-key" || sub === "read-header")
	) {
		// root only, and without the database: they handle the keys of an encrypted disk (cli/disk-keys.ts)
		const { diskKeysCommand, parseDiskKeys, realDiskKeysDeps } = await import(
			"./disk-keys.js"
		);
		const parsed = parseDiskKeys(sub, rest);
		if (!parsed) {
			io.err(USAGE);
			return EXIT.usage;
		}
		return diskKeysCommand(
			parsed,
			io,
			extras.diskKeys ?? realDiskKeysDeps(env),
		);
	}
	if (command === "disks") {
		// loaded here only: the other commands (the power button's among them) start without the helper and the job code
		const { disksCommand, parseDisks } = await import("./disks.js");
		const parsed = parseDisks(sub, rest);
		if (!parsed) {
			io.err(USAGE);
			return EXIT.usage;
		}
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			let helper = extras.helper;
			if (!helper) {
				const { createRealHelper } = await import("@neo/host");
				helper = createRealHelper(
					env.NEO_HELPER_SOCKET ? { socket: env.NEO_HELPER_SOCKET } : {},
				);
			}
			let vm = extras.vm;
			if (!vm) {
				const { createRealVm } = await import("@neo/host");
				vm = createRealVm({});
			}
			let docker = extras.docker;
			if (!docker) {
				const { createRealDocker } = await import("@neo/host");
				docker = createRealDocker({});
			}
			return await disksCommand(parsed, {
				db,
				helper,
				vm,
				docker,
				stacksState: env.NEO_STACKS_STATE ?? "/var/lib/neo/stacks",
				out: io.out,
				err: io.err,
				now,
				actor: ACTOR,
			});
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (command === "secrets" && sub === "init" && rest.length === 0) {
		try {
			const code = initSecrets(
				env.NEO_SECRET_KEY ?? DEFAULT_SECRET_KEY,
				env.NEO_DB ?? DEFAULT_DB,
			);
			if (code !== undefined) io.out(code);
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		}
	}
	if (command === "secrets" && sub === "recover" && rest.length === 0) {
		try {
			const keyPath = env.NEO_SECRET_KEY ?? DEFAULT_SECRET_KEY;
			recoverSecrets(keyPath, await io.readRecoveryCode());
			io.out(`${keyPath} is restored from ${keyPath}.recovery.`);
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		}
	}
	if (command === "keygen" && sub === "--default" && rest.length === 0) {
		try {
			// The key first: without it nothing is created, not even the database.
			const dataKey = loadKeyFile(env.NEO_SECRET_KEY ?? DEFAULT_SECRET_KEY);
			const db = openDb(env.NEO_DB ?? DEFAULT_DB);
			try {
				// The installer runs this before the service has started, so the table may not exist yet.
				runMigrations(db);
				const { publicKey, fingerprint } = ensureDefaultSshKey(
					db,
					dataKey,
					now(),
				);
				io.out(publicKey);
				io.out(fingerprint);
			} finally {
				db.$client.close();
			}
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		}
	}
	if (
		command === "gateway" &&
		sub === "route-auth" &&
		rest[1] === "none" &&
		(rest.length === 2 || (rest.length === 3 && rest[2] === "--yes"))
	) {
		// The way out when an address cannot be opened from the panel: from the host itself (root).
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			return openAddress(db, now(), rest[0] ?? "", rest.length === 3, io);
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	const marking =
		command === "gateway" &&
		sub === "other-neod" &&
		(rest.length === 2
			? rest[1] === "off"
			: rest[1] === "--host" &&
				(rest.length === 3 || (rest.length === 4 && rest[3] === "--yes")));
	const also =
		command === "gateway" &&
		sub === "also-at" &&
		(rest.length === 1 || (rest.length === 2 && rest[0] === "off"));
	if (marking || also) {
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			return marking
				? markAddress(
						db,
						now(),
						rest[0] ?? "",
						rest[2],
						rest[3] === "--yes",
						io,
					)
				: alsoAt(db, now(), rest.at(-1) ?? "", rest.length === 1, io);
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (
		command === "gateway" &&
		(sub === "status" || sub === "unlock") &&
		rest.length === 0
	) {
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			const settings = readGatewaySettings(db);
			if (sub === "status") {
				io.out(
					settings.names
						? `gateway: https://neo.${settings.names.sub}.${settings.names.base}`
						: "gateway: not set up",
				);
				io.out(
					settings.locked
						? "panel: locked to the gateway (listens on 127.0.0.1 only)"
						: "panel: also on its plain address",
				);
				const routes = new RouteStore(db, now).list();
				const marks = otherNeodsOf(db, routes);
				for (const route of routes) {
					const host = marks.get(route.id);
					if (host && settings.names)
						io.out(
							`other neod: https://${route.label}.${zoneOf(settings.names)} leads to ${host}`,
						);
				}
				for (const origin of readAlsoAt(db))
					io.out(`panel also answers to: ${origin}`);
				return EXIT.done;
			}
			if (!settings.locked) {
				io.out("The plain address is not closed; nothing to do.");
				return EXIT.done;
			}
			setGatewayLocked(db, false, now());
			writeAudit(db, now(), { actor: ACTOR, action: "gateway.unlock" });
			const origins = (env.NEO_ORIGINS ?? "").split(",").map((o) => o.trim());
			const plain =
				origins.find(
					(o) =>
						o.startsWith("http://") &&
						!/\/\/(127\.0\.0\.1|localhost)\b/.test(o),
				) ?? origins.find((o) => o.startsWith("http://"));
			io.out(
				`The plain address is open again${plain ? `: ${plain}` : ""} (neod listens on NEO_BIND after the restart).`,
			);
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (command === "signin" && sub === "unlock" && rest.length === 0) {
		// The waits after many sign-in attempts, ended from the host itself (root).
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			const cleared = createSigninLimit(db).clearAll();
			writeAudit(db, now(), { actor: ACTOR, action: "signin.unlocked" });
			io.out(
				`Cleared ${cleared} sign-in count${cleared === 1 ? "" : "s"}. The counts per address are cleared too.`,
			);
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (command === "access" && sub === "reset" && rest.length === 0) {
		// The way back in after a policy that locked the owner out: the recommended preset, from the host itself (root).
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			writePolicy(db, structuredClone(PRESET), ACTOR, now(), {
				action: "access.reset",
			});
			io.out("Network access policy reset to the recommended preset.");
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	// Run by `neo update rollback --with-db` on the restored file: neod's own database is not opened, and the file's schema
	// stays as it is.
	if (command === "signin" && sub === "sign-out-database") {
		const [file, ...more] = rest;
		if (file === undefined || more.length > 0) {
			io.err(USAGE);
			return EXIT.usage;
		}
		const why = signEverybodyOut(file, now());
		if (why !== null) {
			io.err(`Nobody was signed out: ${why}.`);
			return EXIT.failed;
		}
		io.out("Everybody is signed out in that database.");
		return EXIT.done;
	}
	if (
		command === "device" &&
		((sub === "list" && rest.length === 0) ||
			(sub === "approve" && (rest[0] !== "--button" || rest.length === 1)) ||
			(sub === "revoke" && rest.length === 1 && rest[0] !== undefined))
	) {
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			const devices = createDevices(db, now);
			if (sub === "list") {
				const when = (t: number | null) =>
					t === null ? "-" : new Date(t).toISOString();
				for (const d of devices.list())
					io.out(
						[
							d.id,
							d.name,
							d.approvedBy === undefined
								? d.approvedVia
								: `${d.approvedVia}: ${d.approvedBy}`,
							when(d.lastSeenAt),
							d.lastNetwork ?? "-",
							d.revokedAt === null ? "-" : `revoked ${when(d.revokedAt)}`,
						].join("\t"),
					);
				return EXIT.done;
			}
			if (sub === "approve") {
				// the page shows the code in two groups: typed with the space between, it comes as two arguments
				const approved =
					rest[0] === "--button"
						? devices.approve("button")
						: devices.approve("cli", rest.join("") || undefined);
				if (!approved) {
					io.err("Nothing is waiting.");
					return EXIT.nothing;
				}
				if (approved === "wrong-code") {
					io.err(
						rest[0] === undefined
							? "Give the code that the waiting page shows: neo device approve <code>"
							: "That is not the code of the waiting device. Nothing was approved.",
					);
					return EXIT.failed;
				}
				io.out(`Approved ${approved.deviceName} (${approved.network}).`);
				return EXIT.done;
			}
			const revoked = devices.revoke(rest[0] as string, { actor: ACTOR });
			if (!revoked) {
				io.err("No such device.");
				return EXIT.failed;
			}
			io.out(`Revoked ${revoked.name}.`);
			return EXIT.done;
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (
		command === "passkey" &&
		((sub === "list" && rest.length === 0) ||
			(sub === "only-off" && rest.length === 0) ||
			(sub === "remove" && rest.length === 1 && rest[0] !== undefined))
	) {
		const db = openDb(env.NEO_DB ?? DEFAULT_DB);
		try {
			runMigrations(db);
			const passkeys = createPasskeys(db, {
				now,
				totpEnabled: createTotp(db, undefined, now).enabled,
			});
			if (sub === "list") {
				const when = (t: number | null) =>
					t === null ? "-" : new Date(t).toISOString();
				for (const p of passkeys.list())
					io.out(
						[
							p.id,
							printable(p.name),
							p.works ? p.rpId : `${p.rpId} (does not work here)`,
							when(p.lastUsedAt),
							p.lastUsedNetwork ?? "-",
							p.counterAlertAt === null
								? "-"
								: `counter went backwards ${when(p.counterAlertAt)}`,
						].join("\t"),
					);
				const { passwordless, codeWithPasskey } = passkeys.account();
				io.out(
					`passwordless: ${passwordless ? `on (${passkeys.passwordlessInForce() ? "in force" : "not in force"})` : "off"}\tcode with passkey: ${codeWithPasskey ? "on" : "off"}`,
				);
				return EXIT.done;
			}
			if (sub === "only-off") {
				const off = passkeys.onlyOff();
				if (off.networks.length === 0 && !off.passwordless) {
					io.out("Password and code were on everywhere.");
					return EXIT.done;
				}
				const labels = off.networks.map((n) => NETWORK_LABELS[n]);
				io.out(
					[
						labels.length > 0
							? `Passkey only is off on ${labels.join(", ")}.`
							: undefined,
						off.passwordless ? "Passwordless is off." : undefined,
					]
						.filter((line) => line !== undefined)
						.join(" "),
				);
				return EXIT.done;
			}
			try {
				const removed = passkeys.remove(rest[0] as string, "cli");
				io.out(`Removed ${printable(removed.name)}.`);
				return EXIT.done;
			} catch (error) {
				if (error instanceof NeoError && error.code === "NOT_FOUND") {
					io.err("No such passkey.");
					return EXIT.failed;
				}
				throw error;
			}
		} catch (error) {
			io.err(error instanceof Error ? error.message : "The command failed.");
			return EXIT.failed;
		} finally {
			db.$client.close();
		}
	}
	if (command === "app-login") {
		const parsed = parseAppLogin(sub, rest);
		if (parsed) return appLogin(parsed, env, io, now);
	}
	const isRevoke =
		command === "sessions" && sub === "revoke" && rest.length <= 1;
	const simple = ["reset-password", "disable-2fa", "setup-token"];
	const keepDevices =
		command === "reset-password" &&
		sub === "--keep-devices" &&
		rest.length === 0;
	if (
		!isRevoke &&
		!keepDevices &&
		!(simple.includes(command ?? "") && sub === undefined)
	) {
		io.err(USAGE);
		return EXIT.usage;
	}
	const db = openDb(env.NEO_DB ?? DEFAULT_DB);
	try {
		// The commands below read columns a release adds (the passkeys' account settings): bring the database up to date first, as
		// the other commands do.
		runMigrations(db);
		const noOwner = () => {
			io.err("There is no owner yet; finish the first-run setup first.");
			return EXIT.failed;
		};
		if (command === "reset-password") {
			const wasPasswordless = db.select().from(owner).get()?.passwordless;
			const done = await resetPassword(db, now(), await io.readPassword(), {
				keepDevices,
			});
			if (!done) return noOwner();
			io.out("The password was changed and all sessions were signed out.");
			io.out(
				keepDevices
					? "The approved devices are kept."
					: "Each device is approved again at its next sign-in.",
			);
			// for somebody who resets because of a break-in: what a reset does not end
			io.out(
				"Kept: API tokens (they work again once you sign in), passkeys for the panel, guests and the secrets of registered apps.",
			);
			io.out(
				"Revoke what somebody else may have under Settings (API tokens, passkeys, guests, sign-in from outside).",
			);
			if (wasPasswordless)
				io.out(
					"Passwordless is off: password and code work again. Your passkeys are kept.",
				);
		} else if (command === "disable-2fa") {
			const wasWithCode = db.select().from(owner).get()?.codeWithPasskey;
			if (!disableTwoFactor(db, now())) return noOwner();
			io.out("Two-factor authentication is off.");
			if (wasWithCode) io.out("Passkeys no longer ask for a code either.");
		} else if (command === "setup-token") {
			if (db.select().from(owner).get()) {
				io.err("An owner already exists; no setup token is issued.");
				return EXIT.failed;
			}
			const token = issueSetupToken(db, now());
			writeAudit(db, now(), { actor: ACTOR, action: "setup-token.issued" });
			io.out(token);
		} else {
			const count = revokeSessions(db, now(), rest[0]);
			io.out(`Revoked ${count} session(s).`);
		}
		return EXIT.done;
	} catch (error) {
		io.err(error instanceof Error ? error.message : "The command failed.");
		return EXIT.failed;
	} finally {
		db.$client.close();
	}
}

// `import.meta.url` is the real path, so resolve a symlinked entry (/opt/neo/current/...) before comparing.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await runNeo(process.argv.slice(2), process.env, {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
		readPassword: () => readLine(process.stdin, process.stderr),
		readSecret: (label) => readLine(process.stdin, process.stderr, label),
		readRecoveryCode: () =>
			readLine(process.stdin, process.stderr, "Recovery code: "),
		readRepoPassword: () =>
			readLine(process.stdin, process.stderr, "Repository password: "),
		...(process.stdin.isTTY
			? {
					ask: async (question: string) => {
						const rl = createInterface({
							input: process.stdin,
							output: process.stderr,
						});
						try {
							return await rl.question(question);
						} finally {
							rl.close();
						}
					},
				}
			: {}),
	});
	// `docker wall-check` looks at shares: one that hangs must not keep the command alive
	if (process.argv[2] === "docker") {
		const { leave } = await import("../jobs/leave.js");
		leave(Number(process.exitCode ?? 0));
	}
}

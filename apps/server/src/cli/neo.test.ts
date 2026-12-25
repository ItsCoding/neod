import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_LOGIN_POLICY } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	addPasskeyRow,
	login,
	setGatewayNames,
	signIn,
} from "../../test/signin.js";
import {
	PRESET,
	readPolicy,
	SIGNIN_DEFAULTS,
	writePolicy,
} from "../access/policy.js";
import { saveClient } from "../app-login/clients.js";
import { nameOwnerPerson } from "../app-login/ground.js";
import { createRecords } from "../app-login/public/records.js";
import { addStack } from "../app-login/test-harness.js";
import { COMMON_PASSWORDS } from "../auth/common-passwords.js";
import { createDevices } from "../auth/devices.js";
import { type Auth, createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	appAccess,
	appPassKey,
	appPasskey,
	appPerson,
	appPublic,
	audit,
	gatewayNeod,
	oidcClient,
	oidcKey,
	owner,
	passkey,
	publicHostname,
	session,
	setting,
	signinFailure,
	sshKey,
	stackExposure,
	totpRecoveryCode,
} from "../db/schema.js";
import { markOtherNeod } from "../gateway/other-neod.js";
import { RouteStore } from "../gateway/routes.js";
import { decrypt, encrypt } from "../secrets/cipher.js";
import { generateKeyFile, loadKeyFile } from "../secrets/keyfile.js";
import { unwrapWithRecovery } from "../secrets/recovery.js";
import { readAlsoAt } from "../settings/also-at.js";
import { type CliIo, EXIT, readLine, runNeo } from "./neo.js";

describe("readLine", () => {
	const stream = (isTTY: boolean) =>
		Object.assign(new PassThrough(), { isTTY }) as unknown as NodeJS.ReadStream;
	const prompt = () => {
		const chunks: string[] = [];
		const out = new PassThrough();
		out.on("data", (c) => chunks.push(String(c)));
		return { out, text: () => chunks.join("") };
	};

	test("on a terminal it asks on the prompt stream and never echoes what is typed", async () => {
		const input = stream(true);
		const p = prompt();
		const done = readLine(input, p.out);
		input.write("hunter2 hunter2\n");
		expect(await done).toBe("hunter2 hunter2");
		await new Promise((resolve) => setImmediate(resolve));
		expect(p.text()).toBe("New password: \n");
	});

	test("the prompt text is the caller's, and a code typed on a terminal is not echoed either", async () => {
		const input = stream(true);
		const p = prompt();
		const done = readLine(input, p.out, "Recovery code: ");
		input.write("0123-4567\n");
		expect(await done).toBe("0123-4567");
		await new Promise((resolve) => setImmediate(resolve));
		expect(p.text()).toBe("Recovery code: \n");
	});

	test("piped input is read as is, with no prompt", async () => {
		const input = stream(false);
		const p = prompt();
		const done = readLine(input, p.out);
		input.end("from a pipe\nsecond\n");
		expect(await done).toBe("from a pipe");
		expect(p.text()).toBe("");
	});
});

const OLD = "old password value";
const NEW = "brand new password";
const T = 1_800_000_000_000;

/** A password login of an owner without TOTP: always a session. */
const loginSession = (auth: Auth, password: string, ip: string) =>
	signIn(auth, password, ip);

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

async function fixture(env: NodeJS.ProcessEnv = {}) {
	const dir = mkdtempSync(join(tmpdir(), "neo-cli-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "neo.db");
	const db = openDb(path);
	runMigrations(db);
	const auth = createAuth(db, { now: () => T });
	await auth.setupWithToken(issueSetupToken(db, T), OLD);
	const out: string[] = [];
	const err: string[] = [];
	let password = NEW;
	const io: CliIo = {
		out: (l) => out.push(l),
		err: (l) => err.push(l),
		readPassword: async () => password,
		readRecoveryCode: async () => "",
	};
	let clock = T + 1000;
	const run = (...argv: string[]) =>
		runNeo(argv, { NEO_DB: path, ...env }, io, () => clock);
	/** The same database and terminal, with another environment. */
	const runWith = (other: NodeJS.ProcessEnv, ...argv: string[]) =>
		runNeo(argv, { NEO_DB: path, ...other }, io, () => clock);
	cleanup.push(() => db.$client.close());
	return {
		db,
		auth,
		run,
		runWith,
		out,
		err,
		setPassword: (p: string) => (password = p),
		/** The time the next command runs at. */
		setClock: (t: number) => {
			clock = t;
		},
	};
}

describe("neo reset-password", () => {
	test("changes the hash, signs everyone out and is audited", async () => {
		const { db, auth, run, out } = await fixture();
		const before = db.select().from(owner).get()?.passwordHash;
		const { cookie } = await loginSession(auth, OLD, "1.1.1.1");
		expect(await run("reset-password")).toBe(EXIT.done);
		const after = db.select().from(owner).get()?.passwordHash;
		expect(after).not.toBe(before);
		expect(after).toMatch(/^\$argon2id\$/);
		expect(auth.validate(cookie, "lan")).toBeNull();
		await loginSession(auth, NEW, "1.1.1.1");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("reset-password");
		expect(out.join("\n")).not.toContain(NEW);
	});

	/** An approved device, one waiting, the owner's passkey for outside and what it is signed in with there. */
	async function known(f: Awaited<ReturnType<typeof fixture>>) {
		const devices = createDevices(f.db, () => T);
		devices.issue("Chrome on Linux", "cli", false);
		devices.startApproval({
			deviceName: "Safari on macOS",
			network: "lan",
			ip: "192.168.1.5",
			via: "button",
			method: "password",
		});
		nameOwnerPerson(f.db, "sam", T);
		const person = f.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id as string;
		f.db
			.insert(appPasskey)
			.values({
				id: "outside",
				personId: person,
				credentialId: "credential",
				publicKey: Buffer.from([1]),
				counter: 0,
				rpId: "example.com",
				name: "Phone",
				createdAt: T,
			})
			.run();
		createRecords(f.db, () => T).upsert(
			"Session",
			"there",
			{ accountId: person, uid: "u" },
			3600,
		);
		const count = (query: string) =>
			f.db.$client.prepare(`select count(*) from ${query}`).pluck().get();
		return { person, count };
	}

	test("a reset forgets devices, the waiting one and the passkey for outside", async () => {
		const f = await fixture();
		const { person, count } = await known(f);
		expect(count("oidc_record where person_id is not null")).toBe(1);
		expect(await f.run("reset-password")).toBe(EXIT.done);
		expect(count("login_device where revoked_at is null")).toBe(0);
		expect(count("login_request where state = 'waiting'")).toBe(0);
		expect(count("app_passkey")).toBe(0);
		expect(count("oidc_record where person_id is not null")).toBe(0);
		expect(createRecords(f.db, () => T).endedAt(person)).not.toBeNull();
		expect(f.out).toContain(
			"Each device is approved again at its next sign-in.",
		);
		expect(f.out.join("\n")).toMatch(
			/Kept: API tokens.*passkeys for the panel, guests and the secrets of registered apps/,
		);
	});

	test("reset-password --keep-devices keeps the approved devices and nothing else", async () => {
		const f = await fixture();
		const { count } = await known(f);
		expect(await f.run("reset-password", "--keep-devices")).toBe(EXIT.done);
		expect(count("login_device where revoked_at is null")).toBeGreaterThan(0);
		expect(count("login_request where state = 'waiting'")).toBe(0);
		expect(count("app_passkey")).toBe(0);
		expect(f.out).toContain("The approved devices are kept.");
		expect(await f.run("reset-password", "--keep-all")).toBe(EXIT.usage);
	});

	test("a common password changes nothing and is not printed", async () => {
		const { db, run, err, setPassword } = await fixture();
		const before = db.select().from(owner).get()?.passwordHash;
		const [common = ""] = COMMON_PASSWORDS;
		setPassword(common.toUpperCase());
		expect(await run("reset-password")).toBe(EXIT.failed);
		expect(db.select().from(owner).get()?.passwordHash).toBe(before);
		expect(err.join("\n")).toMatch(/common/);
		expect(err.join("\n").toLowerCase()).not.toContain(common);
	});

	test("a too short password changes nothing", async () => {
		const { db, run, err, setPassword } = await fixture();
		const before = db.select().from(owner).get()?.passwordHash;
		setPassword("short");
		expect(await run("reset-password")).toBe(EXIT.failed);
		expect(db.select().from(owner).get()?.passwordHash).toBe(before);
		expect(err.join("\n")).not.toContain("short\n");
	});
});

describe("neo disable-2fa", () => {
	test("clears the secret, the pending secret, the flag, the step and the recovery codes, and the password alone signs in again", async () => {
		const { db, auth, run } = await fixture();
		db.update(owner)
			.set({
				totpSecretEnc: "enc",
				totpEnabledAt: T,
				totpPendingEnc: "pending",
				totpLastStep: 5,
			})
			.run();
		db.insert(totpRecoveryCode)
			.values([
				{ id: "a", ownerId: "owner", codeHash: "h1" },
				{ id: "b", ownerId: "owner", codeHash: "h2", usedAt: T },
			])
			.run();
		expect(auth.totp.enabled()).toBe(true);
		expect("challenge" in (await login(auth, OLD, "1.1.1.1"))).toBe(true);
		expect(await run("disable-2fa")).toBe(EXIT.done);
		expect(db.select().from(owner).get()).toMatchObject({
			totpSecretEnc: null,
			totpEnabledAt: null,
			totpPendingEnc: null,
			totpLastStep: null,
		});
		expect(db.select().from(totpRecoveryCode).all()).toHaveLength(0);
		expect(auth.totp.status()).toEqual({
			enabled: false,
			recoveryCodesRemaining: 0,
		});
		await loginSession(auth, OLD, "1.1.1.1");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.some((r) => r.action === "disable-2fa"),
		).toBe(true);
	});
});

describe("neo access reset", () => {
	test("a stored custom policy is replaced by the preset, audited as access.reset, and the CLI says so", async () => {
		const { db, run, out } = await fixture();
		const custom = structuredClone(PRESET);
		custom.levels.docker.tailscale = "hidden";
		custom.extraLan = ["192.168.9.0/24"];
		writePolicy(db, custom, "owner", T);
		expect(readPolicy(db)).toEqual(custom);
		expect(await run("access", "reset")).toBe(EXIT.done);
		expect(readPolicy(db)).toEqual(PRESET);
		expect(out).toContain(
			"Network access policy reset to the recommended preset.",
		);
		const row = db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "access.reset");
		expect(row).toMatchObject({ actor: "cli", ts: T + 1000 });
		// The reset is the one audit row of its own kind: no `access.policy.changed` besides the one the setup wrote.
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "access.policy.changed"),
		).toHaveLength(1);
		expect(row?.detail).toEqual({
			changes: ["docker.tailscale: hidden -> view", "extraLan: none"],
		});
	});

	test("it works without an owner and with nothing stored", async () => {
		const { db, run } = await fixture();
		expect(await run("access", "reset")).toBe(EXIT.done);
		expect(readPolicy(db)).toEqual(PRESET);
	});

	test("the sign-in rules go back to their defaults too", async () => {
		const { db, run } = await fixture();
		const custom = structuredClone(PRESET);
		custom.signin.internet = {
			allowed: true,
			newDevices: "cli",
			idleMinutes: 30,
			maxHours: 100,
			// A stored "Passkey only" goes back to off with the rest of the rules.
			passkeyOnly: true,
		};
		custom.signin.lan.maxHours = 720;
		writePolicy(db, custom, "owner", T);
		expect(await run("access", "reset")).toBe(EXIT.done);
		expect(readPolicy(db).signin).toEqual(SIGNIN_DEFAULTS);
	});

	test("anything else after `access` is the usage text", async () => {
		const { run, err } = await fixture();
		expect(await run("access")).toBe(EXIT.usage);
		expect(await run("access", "reset", "now")).toBe(EXIT.usage);
		expect(await run("access", "wipe")).toBe(EXIT.usage);
		expect(err[0]).toContain("access reset");
	});
});

describe("neo device", () => {
	const waiting = (
		db: Awaited<ReturnType<typeof fixture>>["db"],
		via: "button" | "cli",
	) =>
		createDevices(db, () => T + 1000).startApproval({
			deviceName: "Safari on macOS",
			network: "tailscale",
			ip: "100.64.0.9",
			via,
			method: "password",
		});

	test("list prints one line per device: id, name, approved via, last seen, last network, revoked", async () => {
		const { db, run, out } = await fixture();
		const devices = createDevices(db, () => T);
		const a = devices.issue("Chrome on Linux", "cli", false).device;
		const b = devices.issue("Safari on macOS", "button", false).device;
		devices.touch(b.id, "lan");
		devices.revoke(a.id);
		expect(await run("device", "list")).toBe(EXIT.done);
		expect(out).toHaveLength(2);
		const lines = out.map((l) => l.split("\t"));
		expect(lines.find((l) => l[0] === a.id)).toEqual([
			a.id,
			"Chrome on Linux",
			"cli",
			"-",
			"-",
			`revoked ${new Date(T).toISOString()}`,
		]);
		expect(lines.find((l) => l[0] === b.id)).toEqual([
			b.id,
			"Safari on macOS",
			"button",
			new Date(T).toISOString(),
			"lan",
			"-",
		]);
	});

	test("list with nothing stored prints nothing and succeeds", async () => {
		const { run, out } = await fixture();
		expect(await run("device", "list")).toBe(EXIT.done);
		expect(out).toEqual([]);
	});

	test("approve lets the waiting device in and says which one and from where", async () => {
		const { db, run, out } = await fixture();
		const { challenge, code } = waiting(db, "cli");
		expect(await run("device", "approve", code)).toBe(EXIT.done);
		expect(out).toEqual(["Approved Safari on macOS (tailscale)."]);
		const devices = createDevices(db, () => T + 1000);
		expect(
			devices.approvalState(challenge, "100.64.0.9", "tailscale").state,
		).toBe("approved");
	});

	test("approve takes the code typed in the two groups the page shows", async () => {
		const { db, run, out } = await fixture();
		const { code } = waiting(db, "cli");
		expect(
			await run("device", "approve", code.slice(0, 3), code.slice(3)),
		).toBe(EXIT.done);
		expect(out).toEqual(["Approved Safari on macOS (tailscale)."]);
	});

	test("approve without or with a wrong code approves nothing", async () => {
		const { db, run, out, err } = await fixture();
		const { challenge, code } = waiting(db, "cli");
		const wrong = code === "222222" ? "333333" : "222222";
		expect(await run("device", "approve")).toBe(EXIT.failed);
		expect(await run("device", "approve", wrong)).toBe(EXIT.failed);
		expect(err).toEqual([
			"Give the code that the waiting page shows: neo device approve <code>",
			"That is not the code of the waiting device. Nothing was approved.",
		]);
		expect(out).toEqual([]);
		expect(
			createDevices(db, () => T + 1000).approvalState(
				challenge,
				"100.64.0.9",
				"tailscale",
			).state,
		).toBe("waiting");
		expect(await run("device", "approve", code.toUpperCase())).toBe(EXIT.done);
	});

	test("approve with nothing waiting says so and exits with its own code (3), not 1", async () => {
		const { run, out, err } = await fixture();
		expect(await run("device", "approve")).toBe(EXIT.nothing);
		expect(err).toEqual(["Nothing is waiting."]);
		expect(out).toEqual([]);
	});

	test("approve --button approves a row that waits for the button", async () => {
		const { db, run, out } = await fixture();
		waiting(db, "button");
		expect(await run("device", "approve", "--button")).toBe(EXIT.done);
		expect(out).toEqual(["Approved Safari on macOS (tailscale)."]);
	});

	test("approve --button refuses a row that waits for the CLI, which stays waiting", async () => {
		const { db, run, out, err } = await fixture();
		const { challenge, code } = waiting(db, "cli");
		expect(await run("device", "approve", "--button")).toBe(EXIT.nothing);
		expect(err).toEqual(["Nothing is waiting."]);
		expect(out).toEqual([]);
		expect(
			createDevices(db, () => T + 1000).approvalState(
				challenge,
				"100.64.0.9",
				"tailscale",
			).state,
		).toBe("waiting");
		expect(await run("device", "approve", code)).toBe(EXIT.done);
	});

	test("approve does not approve a row that ran out", async () => {
		const { db, err } = await fixture();
		waiting(db, "cli");
		const late = (...argv: string[]) =>
			runNeo(
				argv,
				{ NEO_DB: db.$client.name },
				{
					out: () => {},
					err: (l) => err.push(l),
					readPassword: async () => "",
					readRecoveryCode: async () => "",
				},
				() => T + 1000 + 3 * 60_000,
			);
		expect(await late("device", "approve")).toBe(EXIT.nothing);
		expect(err).toEqual(["Nothing is waiting."]);
	});

	test("revoke ends the device and its sessions", async () => {
		const { db, run, out } = await fixture();
		const devices = createDevices(db, () => T);
		const { device } = devices.issue("Chrome on Linux", "cli", false);
		expect(await run("device", "revoke", device.id)).toBe(EXIT.done);
		expect(out).toEqual(["Revoked Chrome on Linux."]);
		expect(devices.list().find((d) => d.id === device.id)?.revokedAt).toBe(
			T + 1000,
		);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.some((r) => r.actor === "cli" && r.action.startsWith("device")),
		).toBe(true);
	});

	test("revoke of an unknown id says so and exits 1", async () => {
		const { run, out, err } = await fixture();
		expect(await run("device", "revoke", "nope")).toBe(EXIT.failed);
		expect(err).toEqual(["No such device."]);
		expect(out).toEqual([]);
	});

	test("anything else after `device` is the usage text", async () => {
		const { run, err } = await fixture();
		expect(await run("device")).toBe(EXIT.usage);
		expect(await run("device", "list", "now")).toBe(EXIT.usage);
		expect(await run("device", "approve", "--button", "b")).toBe(EXIT.usage);
		expect(await run("device", "revoke")).toBe(EXIT.usage);
		expect(await run("device", "revoke", "a", "b")).toBe(EXIT.usage);
		expect(await run("device", "wipe")).toBe(EXIT.usage);
		expect(err[0]).toContain("device approve <code>");
	});
});

describe("neo sessions revoke", () => {
	test("revokes all sessions, or just one by id", async () => {
		const { db, auth, run } = await fixture();
		const a = await loginSession(auth, OLD, "1.1.1.1");
		const b = await loginSession(auth, OLD, "1.1.1.1");
		expect(await run("sessions", "revoke", a.session.id)).toBe(EXIT.done);
		expect(auth.validate(a.cookie, "lan")).toBeNull();
		expect(auth.validate(b.cookie, "lan")).not.toBeNull();
		expect(await run("sessions", "revoke")).toBe(EXIT.done);
		expect(auth.validate(b.cookie, "lan")).toBeNull();
		expect(
			db
				.select()
				.from(session)
				.all()
				.every((s) => s.revokedAt),
		).toBe(true);
	});
});

describe("neo signin unlock", () => {
	const counted = (db: ReturnType<typeof openDb>) =>
		db
			.insert(signinFailure)
			.values([
				{ key: "network:internet", failures: 40, lastAt: T },
				{ key: "device:d1", failures: 3, lastAt: T },
			])
			.run();

	test("neod signin unlock clears the counts", async () => {
		const { db, run, out } = await fixture();
		counted(db);
		expect(await run("signin", "unlock")).toBe(EXIT.done);
		expect(db.select().from(signinFailure).all()).toEqual([]);
		expect(out.join("\n")).toContain("Cleared 2 sign-in counts.");
		expect(out.join("\n")).toContain("per address");
		const rows = db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "signin.unlocked");
		expect(rows.map((r) => r.actor)).toEqual(["cli"]);
	});

	test("says when there was nothing", async () => {
		const { run, out } = await fixture();
		expect(await run("signin", "unlock")).toBe(EXIT.done);
		expect(out.join("\n")).toContain("Cleared 0 sign-in counts.");
	});

	test("reset-password clears them too", async () => {
		const { db, run } = await fixture();
		counted(db);
		expect(await run("reset-password")).toBe(EXIT.done);
		expect(db.select().from(signinFailure).all()).toEqual([]);
	});

	test("takes no argument", async () => {
		const { run, err } = await fixture();
		expect(await run("signin", "unlock", "all")).toBe(EXIT.usage);
		expect(await run("signin")).toBe(EXIT.usage);
		expect(err[0]).toContain("signin unlock");
	});
});

describe("neo setup-token", () => {
	test("prints a token that sets up a fresh database", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-cli-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const path = join(dir, "neo.db");
		const db = openDb(path);
		runMigrations(db);
		cleanup.push(() => db.$client.close());
		const out: string[] = [];
		const io: CliIo = {
			out: (l) => out.push(l),
			err: () => {},
			readRecoveryCode: async () => "",
			readPassword: async () => "",
		};
		expect(await runNeo(["setup-token"], { NEO_DB: path }, io, () => T)).toBe(
			EXIT.done,
		);
		const auth = createAuth(db, { now: () => T + 1000 });
		await auth.setupWithToken(out[0] as string, NEW);
	});

	test("refuses once an owner exists, and mints nothing", async () => {
		const { db, run, err } = await fixture();
		expect(await run("setup-token")).toBe(EXIT.failed);
		expect(err.join("\n")).toContain("owner already exists");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).not.toContain("setup-token.issued");
	});
});

describe("neo secrets init", () => {
	function keyFixture() {
		const dir = mkdtempSync(join(tmpdir(), "neo-secrets-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const key = join(dir, "secret.key");
		const out: string[] = [];
		const err: string[] = [];
		const io: CliIo = {
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			readPassword: async () => "",
			readRecoveryCode: async () => "",
		};
		const dbPath = join(dir, "neo.db");
		// NEO_DB points into the temp dir: the command only looks at a database that is already there.
		const env = { NEO_SECRET_KEY: key, NEO_DB: dbPath };
		const run = () => runNeo(["secrets", "init"], env, io, () => T);
		return { dir, key, dbPath, out, err, run };
	}

	test("creates the key 0600 and a recovery blob next to it, and prints the recovery code once", async () => {
		const { dir, key, out, run } = keyFixture();
		expect(await run()).toBe(EXIT.done);
		expect(statSync(key).mode & 0o777).toBe(0o600);
		const blobPath = `${key}.recovery`;
		expect(statSync(blobPath).mode & 0o777).toBe(0o600);
		const code = out.find((l) => /^([0-9a-f]{8}-){7}[0-9a-f]{8}$/.test(l));
		expect(code).toBeDefined();
		expect(
			unwrapWithRecovery(
				readFileSync(blobPath, "utf8").trim(),
				code as string,
			).equals(loadKeyFile(key)),
		).toBe(true);
		expect(out.join("\n")).not.toContain(readFileSync(key, "utf8").trim());
		expect(existsSync(join(dir, "neo.db"))).toBe(false);
	});

	test("a second run prints nothing and changes nothing", async () => {
		const { key, out, run } = keyFixture();
		await run();
		const before = [key, `${key}.recovery`].map((p) => readFileSync(p));
		out.length = 0;
		expect(await run()).toBe(EXIT.done);
		expect(out).toEqual([]);
		expect([key, `${key}.recovery`].map((p) => readFileSync(p))).toEqual(
			before,
		);
	});

	test("an existing key without a blob stays as it is and no code is printed", async () => {
		const { key, out, run } = keyFixture();
		await run();
		rmSync(`${key}.recovery`);
		const before = readFileSync(key);
		out.length = 0;
		expect(await run()).toBe(EXIT.done);
		expect(out).toEqual([]);
		expect(readFileSync(key)).toEqual(before);
	});

	test("a key that group or others can read is an error, not a silent pass", async () => {
		const { key, run } = keyFixture();
		await run();
		chmodSync(key, 0o644);
		expect(await run()).toBe(EXIT.failed);
	});

	const LOST =
		"secret.key is missing but sealed secrets exist: restore secret.key from backup, or run `sudo neo secrets recover`";

	test("a lost key with its recovery blob still there is an error: nothing is minted, the blob is unchanged", async () => {
		const { key, out, err, run } = keyFixture();
		await run();
		const blob = readFileSync(`${key}.recovery`);
		rmSync(key);
		out.length = 0;
		expect(await run()).toBe(EXIT.failed);
		expect(err.join("\n")).toContain(LOST);
		expect(out).toEqual([]);
		expect(existsSync(key)).toBe(false);
		expect(existsSync(`${key}.new`)).toBe(false);
		expect(readFileSync(`${key}.recovery`)).toEqual(blob);
	});

	test("a lost key with sealed keys in the database is an error even without a blob", async () => {
		const { dbPath, key, err, run } = keyFixture();
		const db = openDb(dbPath);
		runMigrations(db);
		db.insert(sshKey)
			.values({
				id: "k1",
				name: "mine",
				publicKey: "ssh-ed25519 AAAA mine",
				privateKeyEnc: "x",
				fingerprint: "SHA256:abc",
				isDefault: false,
				createdAt: 1,
			})
			.run();
		db.$client.close();
		expect(await run()).toBe(EXIT.failed);
		expect(err.join("\n")).toContain(LOST);
		expect(existsSync(key)).toBe(false);
		expect(existsSync(`${key}.recovery`)).toBe(false);
	});

	test("a database without sealed keys does not stop a first key", async () => {
		const { dbPath, key, run } = keyFixture();
		const db = openDb(dbPath);
		runMigrations(db);
		db.$client.close();
		expect(await run()).toBe(EXIT.done);
		expect(existsSync(key)).toBe(true);
	});
});

describe("neo secrets recover", () => {
	function lost() {
		const dir = mkdtempSync(join(tmpdir(), "neo-recover-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const key = join(dir, "secret.key");
		const out: string[] = [];
		const err: string[] = [];
		let code = "";
		const io: CliIo = {
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			readPassword: async () => "",
			readRecoveryCode: async () => code,
		};
		const env = { NEO_SECRET_KEY: key, NEO_DB: join(dir, "neo.db") };
		const run = (...argv: string[]) => runNeo(argv, env, io, () => T);
		return {
			key,
			out,
			err,
			run,
			setCode: (c: string) => (code = c),
		};
	}

	test("restores the same key 0600 from the blob and the code, and only then", async () => {
		const { key, out, err, run, setCode } = lost();
		await run("secrets", "init");
		const recoveryCode = out.at(-1) as string;
		const original = readFileSync(key);
		rmSync(key);
		const blob = readFileSync(`${key}.recovery`);

		setCode("0000-wrong");
		expect(await run("secrets", "recover")).toBe(EXIT.failed);
		expect(err.join("\n")).toContain("does not open");
		expect(existsSync(key)).toBe(false);

		setCode(` ${recoveryCode.toUpperCase()} `);
		out.length = 0;
		expect(await run("secrets", "recover")).toBe(EXIT.done);
		expect(readFileSync(key)).toEqual(original);
		expect(statSync(key).mode & 0o777).toBe(0o600);
		expect(readFileSync(`${key}.recovery`)).toEqual(blob);
		expect(out.join("\n")).not.toContain(recoveryCode);
		expect(out.join("\n")).not.toContain(original.toString("utf8").trim());
		expect(existsSync(`${key}.new`)).toBe(false);
	});

	test("refuses when secret.key exists, and leaves it alone", async () => {
		const { key, out, err, run, setCode } = lost();
		await run("secrets", "init");
		setCode(out.at(-1) as string);
		const before = readFileSync(key);
		expect(await run("secrets", "recover")).toBe(EXIT.failed);
		expect(err.join("\n")).toContain("exists");
		expect(readFileSync(key)).toEqual(before);
	});

	test("fails with a clear message when there is no recovery blob", async () => {
		const { key, err, run, setCode } = lost();
		setCode("x");
		expect(await run("secrets", "recover")).toBe(EXIT.failed);
		expect(err.join("\n")).toContain(`${key}.recovery`);
		expect(existsSync(key)).toBe(false);
	});

	test("does not take the code from the command line", async () => {
		const { run, err } = lost();
		expect(await run("secrets", "recover", "0000")).toBe(EXIT.usage);
		expect(err[0]).toContain("Usage:");
	});
});

describe("neo keygen --default", () => {
	const NAME = "id_neo_ed25519";

	function keygenFixture(options: { withKey?: boolean } = {}) {
		const dir = mkdtempSync(join(tmpdir(), "neo-keygen-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const keyPath = join(dir, "secret.key");
		if (options.withKey !== false) generateKeyFile(keyPath);
		const dbPath = join(dir, "neo.db");
		const out: string[] = [];
		const err: string[] = [];
		const io: CliIo = {
			out: (l) => out.push(l),
			err: (l) => err.push(l),
			readPassword: async () => "",
			readRecoveryCode: async () => "",
		};
		const run = (...argv: string[]) =>
			runNeo(argv, { NEO_DB: dbPath, NEO_SECRET_KEY: keyPath }, io, () => T);
		// A second connection, to look at the rows the command left.
		const rows = () => {
			const db = openDb(dbPath);
			try {
				runMigrations(db);
				return db.select().from(sshKey).all();
			} finally {
				db.$client.close();
			}
		};
		return { keyPath, dbPath, out, err, run, rows };
	}

	test("creates the default key, prints only the public key and its fingerprint", async () => {
		const { keyPath, out, run, rows } = keygenFixture();
		expect(await run("keygen", "--default")).toBe(EXIT.done);
		const [row, ...more] = rows();
		expect(more).toEqual([]);
		expect(row).toMatchObject({
			name: NAME,
			isDefault: true,
			createdAt: T,
		});
		expect(row?.publicKey).toMatch(/^ssh-ed25519 \S+ neo-terminal$/);
		expect(row?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
		expect(out).toEqual([row?.publicKey, row?.fingerprint]);

		// The private half is sealed with the data key, bound to the key name, and never printed.
		const enc = row?.privateKeyEnc as string;
		expect(enc).not.toContain("PRIVATE KEY");
		const key = loadKeyFile(keyPath);
		const pem = decrypt(key, enc, NAME);
		expect(pem).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
		expect(() => decrypt(key, enc, "another-name")).toThrow();
		expect(out.join("\n")).not.toContain("PRIVATE KEY");
		expect(out.join("\n")).not.toContain(enc);
	});

	test("a second run prints the same public key and creates nothing", async () => {
		const { out, run, rows } = keygenFixture();
		await run("keygen", "--default");
		const first = [...out];
		const before = rows();
		out.length = 0;
		expect(await run("keygen", "--default")).toBe(EXIT.done);
		expect(out).toEqual(first);
		expect(rows()).toEqual(before);
	});

	test("an existing default key under another name is printed, not replaced", async () => {
		const { dbPath, keyPath, out, run, rows } = keygenFixture();
		const db = openDb(dbPath);
		runMigrations(db);
		db.insert(sshKey)
			.values({
				id: "k1",
				name: "mine",
				publicKey: "ssh-ed25519 AAAA mine",
				privateKeyEnc: encrypt(loadKeyFile(keyPath), "x", "mine"),
				fingerprint: "SHA256:abc",
				isDefault: true,
				createdAt: 1,
			})
			.run();
		db.$client.close();
		expect(await run("keygen", "--default")).toBe(EXIT.done);
		expect(out).toEqual(["ssh-ed25519 AAAA mine", "SHA256:abc"]);
		expect(rows()).toHaveLength(1);
	});

	test("a non-default key that already has the default name does not block the new default key", async () => {
		const { dbPath, keyPath, out, run, rows } = keygenFixture();
		const db = openDb(dbPath);
		runMigrations(db);
		db.insert(sshKey)
			.values({
				id: "k1",
				name: NAME,
				publicKey: "ssh-rsa AAAA imported",
				privateKeyEnc: encrypt(loadKeyFile(keyPath), "x", NAME),
				fingerprint: "SHA256:abc",
				isDefault: false,
				createdAt: 1,
			})
			.run();
		db.$client.close();
		expect(await run("keygen", "--default")).toBe(EXIT.done);
		const defaults = rows().filter((r) => r.isDefault);
		expect(defaults).toHaveLength(1);
		expect(defaults[0]?.name).not.toBe(NAME);
		expect(defaults[0]?.publicKey).toBe(out[0]);
		const pem = decrypt(
			loadKeyFile(keyPath),
			defaults[0]?.privateKeyEnc as string,
			defaults[0]?.name as string,
		);
		expect(pem).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
		// The imported key is untouched.
		expect(rows().find((r) => r.id === "k1")).toMatchObject({
			name: NAME,
			isDefault: false,
		});
	});

	test("without a key file it fails and leaves no key behind", async () => {
		const { err, run, rows } = keygenFixture({ withKey: false });
		expect(await run("keygen", "--default")).toBe(EXIT.failed);
		expect(err.length).toBeGreaterThan(0);
		expect(rows()).toEqual([]);
	});

	test("without --default it prints the usage", async () => {
		const { err, run } = keygenFixture();
		expect(await run("keygen")).toBe(EXIT.usage);
		expect(err[0]).toContain("Usage:");
	});
});

describe("usage", () => {
	test("unknown commands print usage and exit 2", async () => {
		const { run, err } = await fixture();
		expect(await run("frobnicate")).toBe(EXIT.usage);
		expect(await run("sessions")).toBe(EXIT.usage);
		expect(err[0]).toContain("Usage:");
	});
});

describe("neod passkey", () => {
	const setWith = async () => {
		const f = await fixture();
		setGatewayNames(f.db, "example.test");
		return f;
	};

	test("list prints one line per passkey and the account flags", async () => {
		const { db, run, out } = await setWith();
		addPasskeyRow(db, {
			id: "pk-a",
			name: "MacBook",
			createdAt: 10,
			lastUsedAt: T,
			lastUsedNetwork: "tailscale",
		});
		addPasskeyRow(db, {
			id: "pk-b",
			name: "Old phone",
			rpId: "old.example",
			createdAt: 5,
			counterAlertAt: T,
		});
		db.update(owner).set({ passwordless: true }).run();
		expect(await run("passkey", "list")).toBe(EXIT.done);
		expect(out).toEqual([
			`pk-a\tMacBook\texample.test\t${new Date(T).toISOString()}\ttailscale\t-`,
			`pk-b\tOld phone\told.example (does not work here)\t-\t-\tcounter went backwards ${new Date(T).toISOString()}`,
			"passwordless: on (in force)\tcode with passkey: off",
		]);
	});

	test("list and remove print a name with control or bidi characters as visible escapes", async () => {
		const { db, run, out } = await setWith();
		addPasskeyRow(db, {
			id: "pk-a",
			name: `bad${String.fromCodePoint(0x9b)}31m${String.fromCodePoint(0x202e)}gnp.exe\tx`,
			createdAt: 10,
		});
		expect(await run("passkey", "list")).toBe(EXIT.done);
		const line = out[0] as string;
		expect(line).toContain("bad\\u{9b}31m\\u{202e}gnp.exe\\u{9}x");
		expect(line).not.toMatch(
			new RegExp(
				`[${String.fromCodePoint(0x80)}-${String.fromCodePoint(0x9f)}${String.fromCodePoint(0x202e)}]`,
			),
		);
		expect(line.split("\t")).toHaveLength(6);
		expect(await run("passkey", "remove", "pk-a")).toBe(EXIT.done);
		expect(out.at(-1)).toBe("Removed bad\\u{9b}31m\\u{202e}gnp.exe\\u{9}x.");
	});

	test("list says when passwordless is on but not in force", async () => {
		const { db, run, out } = await fixture();
		db.update(owner).set({ passwordless: true, codeWithPasskey: true }).run();
		expect(await run("passkey", "list")).toBe(EXIT.done);
		expect(out).toEqual([
			"passwordless: on (not in force)\tcode with passkey: on",
		]);
	});

	test("remove deletes the passkey, audits it and says so; an unknown id exits 1", async () => {
		const { db, run, out, err } = await setWith();
		addPasskeyRow(db, { id: "pk-a", name: "MacBook" });
		expect(await run("passkey", "remove", "pk-a")).toBe(EXIT.done);
		expect(out).toEqual(["Removed MacBook."]);
		expect(await run("passkey", "remove", "pk-a")).toBe(EXIT.failed);
		expect(err).toEqual(["No such passkey."]);
		const row = db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.removed");
		expect(row?.detail).toMatchObject({ name: "MacBook", by: "cli" });
	});

	test("only-off turns Passkey only and passwordless off and says what it did", async () => {
		const { db, run, out } = await setWith();
		addPasskeyRow(db);
		const p = readPolicy(db);
		p.signin.tailscale.passkeyOnly = true;
		p.signin.internet.passkeyOnly = true;
		writePolicy(db, p, "owner", T);
		db.update(owner).set({ passwordless: true }).run();
		expect(await run("passkey", "only-off")).toBe(EXIT.done);
		expect(out).toEqual([
			"Passkey only is off on Tailscale, Internet. Passwordless is off.",
		]);
		expect(readPolicy(db).signin.tailscale.passkeyOnly).toBe(false);
		expect(db.select().from(owner).get()?.passwordless).toBe(false);
		out.length = 0;
		expect(await run("passkey", "only-off")).toBe(EXIT.done);
		expect(out).toEqual(["Password and code were on everywhere."]);
	});

	test("only-off with only passwordless on says just that", async () => {
		const { db, run, out } = await fixture();
		db.update(owner).set({ passwordless: true }).run();
		expect(await run("passkey", "only-off")).toBe(EXIT.done);
		expect(out).toEqual(["Passwordless is off."]);
	});

	test("anything else is a usage error", async () => {
		const { run, err } = await fixture();
		expect(await run("passkey")).toBe(EXIT.usage);
		expect(await run("passkey", "remove")).toBe(EXIT.usage);
		expect(await run("passkey", "list", "x")).toBe(EXIT.usage);
		expect(err[0]).toContain("passkey only-off");
	});

	test("reset-password turns passwordless off and says so; the passkeys stay", async () => {
		const { db, run, out } = await setWith();
		addPasskeyRow(db);
		db.update(owner).set({ passwordless: true }).run();
		expect(await run("reset-password")).toBe(EXIT.done);
		expect(db.select().from(owner).get()?.passwordless).toBe(false);
		expect(out.join("\n")).toContain("Passwordless is off");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.some((r) => r.action === "passkey.passwordless-off"),
		).toBe(true);
		expect(db.select().from(passkey).all()).toHaveLength(1);
	});

	test("reset-password says nothing of passwordless when it was off", async () => {
		const { run, out } = await fixture();
		expect(await run("reset-password")).toBe(EXIT.done);
		expect(out.join("\n")).not.toContain("Passwordless");
	});

	test("disable-2fa turns 'code with a passkey' off in the same go and audits passkey.code-off by cli", async () => {
		const { db, run, out } = await fixture();
		db.update(owner)
			.set({
				totpSecretEnc: "enc",
				totpEnabledAt: T,
				codeWithPasskey: true,
			})
			.run();
		expect(await run("disable-2fa")).toBe(EXIT.done);
		expect(db.select().from(owner).get()?.codeWithPasskey).toBe(false);
		expect(out.join("\n")).toContain("Passkeys no longer ask for a code");
		const row = db
			.select()
			.from(audit)
			.all()
			.find((r) => r.action === "passkey.code-off");
		expect(row?.detail).toEqual({ by: "cli" });
	});
});

describe("neo gateway route-auth", () => {
	async function routed() {
		const made = await fixture();
		const routes = new RouteStore(made.db, () => T);
		const put = (
			owner: Parameters<RouteStore["put"]>[0]["owner"],
			label: string,
		) =>
			routes.put({
				owner,
				label,
				upstream: {
					host: "172.30.1.2",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
				access: { kind: "any" },
				auth: "login",
			});
		const name = (id: string, label: string, enabled: boolean) =>
			made.db
				.insert(stackExposure)
				.values({
					id,
					stackId: "paperless",
					label,
					service: "web",
					port: 80,
					enabled,
					access: { kind: "any" },
					auth: "login",
					updatedAt: T,
				})
				.run();
		const stored = (id: string) =>
			made.db
				.select()
				.from(stackExposure)
				.all()
				.find((r) => r.id === id)?.auth;
		return { ...made, routes, put, name, stored };
	}

	test("where that leaves a told app without a name, it takes --yes", async () => {
		const { db, put, stored, name, run, err } = await routed();
		put({ kind: "app", id: "nasappnasapp" }, "nas");
		saveClient(
			db,
			T,
			{ kind: "app", id: "nasappnasapp" },
			{
				name: "nas",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
			},
		);
		expect(await run("gateway", "route-auth", "nas", "none")).toBe(EXIT.failed);
		expect(err.join("\n")).toMatch(/may treat a visitor as its owner.*--yes/s);
		expect(new RouteStore(db, () => T).list()[0]?.auth).toBe("login");
		expect(await run("gateway", "route-auth", "nas", "none", "--yes")).toBe(
			EXIT.done,
		);
		expect(new RouteStore(db, () => T).list()[0]?.auth).toBe("none");
		// a name beside one that tells, the same
		name("slota", "paperless", true);
		name("slotb", "second", false);
		saveClient(
			db,
			T,
			{ kind: "stack", id: "paperless", slot: "slota" },
			{
				name: "paperless",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
			},
		);
		expect(await run("gateway", "route-auth", "second", "none")).toBe(
			EXIT.failed,
		);
		expect(stored("slotb")).toBe("login");
	});

	test("the way out: an address is opened, the old value printed, and it is audited", async () => {
		const { db, routes, put, name, stored, run, out } = await routed();
		name("slota", "paperless", true);
		put({ kind: "stack", id: "paperless", slot: "slota" }, "paperless");
		expect(await run("gateway", "route-auth", "paperless", "none")).toBe(
			EXIT.done,
		);
		expect(routes.list()).toMatchObject([{ auth: "none" }]);
		// the stack's own row too, or the next deploy would close it again
		expect(stored("slota")).toBe("none");
		expect(out.join("\n")).toContain("paperless: was login, now none");
		expect(
			db
				.select()
				.from(audit)
				.all()
				.find((r) => r.action.startsWith("gateway.route.auth")),
		).toMatchObject({
			actor: "cli",
			action: "gateway.route.auth none (was login)",
			target: "paperless",
		});
	});

	test("a name that is switched off has no route and is changed in its stack", async () => {
		const { name, stored, run } = await routed();
		name("slota", "paperless", false);
		expect(await run("gateway", "route-auth", "paperless", "none")).toBe(
			EXIT.done,
		);
		expect(stored("slota")).toBe("none");
	});

	test("an address of a machine or a device", async () => {
		const { routes, put, run } = await routed();
		put({ kind: "app", id: "nasappnasapp" }, "nas");
		expect(await run("gateway", "route-auth", "nas", "none")).toBe(EXIT.done);
		expect(routes.list()).toMatchObject([{ auth: "none" }]);
	});

	test("an unknown name, VS Code or another value change nothing", async () => {
		const { routes, put, run, err } = await routed();
		put({ kind: "app", id: "nasappnasapp" }, "nas");
		routes.put({
			owner: { kind: "vscode", id: "host" },
			label: "code",
			upstream: {
				kind: "unix",
				path: "/var/lib/neo-gateway/vscode/host.sock",
				scheme: "http",
			},
			access: { kind: "any" },
		});
		expect(await run("gateway", "route-auth", "nothing", "none")).toBe(
			EXIT.failed,
		);
		expect(err.join("\n")).toContain("no address named nothing");
		expect(await run("gateway", "route-auth", "code", "none")).toBe(
			EXIT.failed,
		);
		for (const value of ["neo", "login"])
			expect(await run("gateway", "route-auth", "nas", value)).not.toBe(
				EXIT.done,
			);
		expect(
			routes
				.list()
				.map((r) => r.auth)
				.sort(),
		).toEqual(["login", "neo"]);
	});
});

describe("neod app-login", () => {
	async function apps(
		options: { keyFile?: boolean; names?: boolean; features?: string } = {},
	) {
		const dir = mkdtempSync(join(tmpdir(), "neo-cli-app-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const keyPath = join(dir, "secret.key");
		if (options.keyFile !== false) generateKeyFile(keyPath);
		const made = await fixture({
			NEO_SECRET_KEY: keyPath,
			NEO_FEATURES: options.features ?? "home,gateway,app-login",
		});
		if (options.names !== false) setGatewayNames(made.db, "example.net");
		addStack(made.db, "immich");
		const app = { kind: "stack", id: "immich" } as const;
		new RouteStore(made.db, () => T).put({
			owner: app,
			label: "immich",
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			auth: "login",
		});
		const audience = saveClient(made.db, T, app, {
			name: "Immich",
			policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
			enabled: true,
		});
		const person = () =>
			made.db.select().from(appPerson).where(eq(appPerson.kind, "owner")).get();
		const keys = () => made.db.select().from(appPassKey).all();
		/** What one command printed. */
		const printed = async (...argv: string[]) => {
			made.out.length = 0;
			expect(await made.run(...argv), made.err.join("\n")).toBe(EXIT.done);
			return made.out.join("\n");
		};
		const listed = async () =>
			(
				JSON.parse(await printed("app-login", "show", "--keys")) as {
					keys: Record<string, unknown>[];
				}
			).keys;
		const audited = (action: string) =>
			made.db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === action);
		return { ...made, audience, person, keys, printed, listed, audited };
	}

	test("sets the owner's e-mail and name", async () => {
		const f = await apps();
		await f.printed(
			"app-login",
			"owner",
			"--email",
			"sam@example.com",
			"--name",
			"Sam Müller",
		);
		expect(f.person()).toMatchObject({
			email: "sam@example.com",
			displayName: "Sam Müller",
		});
		const rows = f.audited("app-login.owner.changed");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.actor).toBe("cli");
		expect(JSON.stringify(rows)).not.toContain("sam@example.com");
	});

	test("leaves the short name to be taken from the install", async () => {
		const f = await apps();
		await f.printed("app-login", "owner", "--email", "sam@example.com");
		expect(f.person()?.updatedAt).toBe(0);
		nameOwnerPerson(f.db, "sam", T);
		expect(f.person()?.shortName).toBe("sam");
		// and once it is set, a change is written down as one
		await f.printed("app-login", "owner", "--email", "other@example.com");
		expect(f.person()?.updatedAt).toBe(T + 1000);
	});

	test("takes no address that is none", async () => {
		const f = await apps();
		expect(await f.run("app-login", "owner", "--email", "not an address")).toBe(
			EXIT.failed,
		);
		expect(f.person()?.email).toBeNull();
		expect(
			await f.run(
				"app-login",
				"owner",
				"--email",
				"sam@example.com",
				"--name",
				"x".repeat(101),
			),
		).toBe(EXIT.failed);
		expect(f.person()?.email).toBeNull();
		await f.printed("app-login", "owner", "--email", "sam@example.com");
		await f.printed("app-login", "owner", "--email", "none");
		expect(f.person()?.email).toBeNull();
	});

	test("shows what an app needs", async () => {
		const f = await apps();
		const text = await f.printed("app-login", "show");
		expect(text).toContain("https://login.lab.example.net");
		expect(text).toContain("/.well-known/jwks.json");
		expect(text).toContain("X-Neo-Jwt-Assertion");
		expect(text).toContain("no e-mail set");
		expect(text).toContain(`immich\taudience ${f.audience}\ttold`);
		expect(f.err.join("\n")).not.toContain("switched off");
		// reading makes no key
		expect(f.keys()).toEqual([]);
	});

	test("says that the sign-in is switched off, beside what it was asked for", async () => {
		const f = await apps({ features: "home,gateway" });
		for (const argv of [["show"], ["rotate-key"]]) {
			f.err.length = 0;
			await f.printed("app-login", ...argv);
			expect(f.err.join("\n"), argv[0]).toContain("switched off");
		}
		// on stderr: the key list stays one that a program can read
		expect(await f.listed()).toHaveLength(1);
	});

	test("says where there is no sign-in address", async () => {
		const f = await apps({ names: false });
		expect(await f.run("app-login", "show")).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain("gateway is not set up");
	});

	test("prints the public keys and no private part", async () => {
		const f = await apps();
		expect(await f.listed()).toEqual([]);
		await f.printed("app-login", "rotate-key");
		const keys = await f.listed();
		expect(keys).toHaveLength(1);
		expect(keys[0]).not.toHaveProperty("d");
	});

	test("changes the key, at once with --now", async () => {
		const f = await apps();
		await f.printed("app-login", "rotate-key");
		const [first] = await f.listed();
		await f.printed("app-login", "rotate-key");
		expect(await f.listed()).toHaveLength(2);
		await f.printed("app-login", "rotate-key", "--now");
		const after = await f.listed();
		expect(after).toHaveLength(1);
		expect(after[0]?.kid).not.toBe(first?.kid);
		const rows = f.audited("app-login.key.rotated");
		expect(rows).toHaveLength(3);
		expect(rows.at(-1)?.detail).toEqual({
			kid: after[0]?.kid,
			immediately: true,
		});
	});

	test("says how long a copied list is good, and what a sudden change does not do", async () => {
		const f = await apps();
		// the first key: nothing to lose, nothing to come back for
		const first = await f.printed("app-login", "rotate-key");
		expect(first).toContain("sudo neo app-login show --keys");
		expect(first).not.toContain("once more");
		await f.listed();
		expect(f.err.join("\n")).not.toContain("leaves it at");

		const planned = await f.printed("app-login", "rotate-key");
		// the old key leaves six minutes after the new one took over
		const [old, next] = f.keys().sort((a, b) => a.signsFrom - b.signsFrom);
		expect(old?.retiredAt).toBe((next?.signsFrom ?? 0) + 6 * 60_000);
		const leaves = new Date(old?.retiredAt ?? 0).toISOString();
		expect(planned).toContain(`once more after ${leaves}`);
		f.err.length = 0;
		await f.listed();
		expect(f.err.join("\n")).toContain(`leaves it at ${leaves}`);

		const sudden = await f.printed("app-login", "rotate-key", "--now");
		expect(sudden).toContain("goes on accepting what they signed");
		// ten minutes is the example's own time; the docs let an app keep a list for up to an hour
		expect(sudden).toContain("up to an hour");
	});

	test("after a second change soon after the first, names the time the last old key leaves", async () => {
		const f = await apps();
		await f.printed("app-login", "rotate-key");
		await f.printed("app-login", "rotate-key");
		const second = Math.max(...f.keys().map((k) => k.signsFrom));
		// the second key has just taken over, the first one has not left the list yet
		f.setClock(second + 2 * 60_000);
		const said = await f.printed("app-login", "rotate-key");
		const third = Math.max(...f.keys().map((k) => k.signsFrom));
		const lastLeaves = new Date(third + 6 * 60_000).toISOString();
		expect(said).toContain(`once more after ${lastLeaves}`);
	});

	test("a change whose audit line cannot be written is not made", async () => {
		const f = await apps();
		await f.printed("app-login", "rotate-key");
		const before = f.keys();
		f.db.$client.exec(
			"create trigger no_audit before insert on audit begin select raise(abort, 'no room'); end",
		);
		expect(await f.run("app-login", "rotate-key", "--now")).toBe(EXIT.failed);
		expect(f.keys()).toEqual(before);
	});

	test("without the key file it changes nothing", async () => {
		const f = await apps({ keyFile: false });
		expect(await f.run("app-login", "rotate-key")).toBe(EXIT.failed);
		expect(f.keys()).toEqual([]);
		expect(f.audited("app-login.key.rotated")).toEqual([]);
	});

	test("anything else is the usage text, which lists the three commands", async () => {
		const f = await apps();
		for (const argv of [
			[],
			["show", "--all"],
			["owner"],
			["owner", "--name", "Sam"],
			["owner", "--email"],
			["owner", "--email", "a@example.com", "--email", "b@example.com"],
			["rotate-key", "--later"],
			["keys"],
		])
			expect(await f.run("app-login", ...argv), argv.join(" ")).toBe(
				EXIT.usage,
			);
		for (const command of ["show", "owner", "rotate-key"])
			expect(f.err[0]).toContain(`app-login ${command}`);
		expect(f.person()?.email).toBeNull();
	});

	/** Public names of the stack, as Cloudflare's service stores them. */
	const publicName = (
		made: Awaited<ReturnType<typeof apps>>,
		over: Partial<typeof publicHostname.$inferInsert> = {},
	) =>
		made.db
			.insert(publicHostname)
			.values({
				id: "h1",
				kind: "stack",
				stackId: "immich",
				hostname: "photos.example.com",
				zone: "example.com",
				service: "web",
				port: 80,
				enabled: true,
				access: { mode: "access", emails: ["sam@example.com"] },
				createdAt: T,
				...over,
			})
			.run();

	test("public does not switch Tell the app on while a guest has a home address that tells nothing", async () => {
		const f = await apps();
		publicName(f);
		f.db
			.insert(stackExposure)
			.values({
				id: "pics",
				stackId: "immich",
				label: "pics",
				service: "web",
				port: 80,
				access: { kind: "any" },
				auth: "login",
				updatedAt: T,
			})
			.run();
		const guest = "a".repeat(32);
		f.db
			.insert(appPerson)
			.values({
				id: guest,
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				displayName: "Robin",
				state: "active",
				createdAt: T,
				updatedAt: T,
			})
			.run();
		f.db
			.insert(appAccess)
			.values({
				personId: guest,
				ownerKind: "stack",
				ownerRef: "immich",
				ownerSlot: "pics",
				createdAt: T,
			})
			.run();
		expect(
			await f.run("app-login", "public", "photos.example.com", "tell", "on"),
		).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain("At pics neod tells the app no name");
		expect(f.db.select().from(appPublic).get()?.tellApp ?? false).toBe(false);
	});

	test("public lists the names behind Access and switches Tell the app", async () => {
		const f = await apps();
		publicName(f);
		publicName(f, {
			id: "h2",
			hostname: "open.example.com",
			port: 90,
			access: { mode: "public" },
		});
		expect(await f.printed("app-login", "public")).toBe(
			"photos.example.com\tnot told",
		);
		await f.printed("app-login", "public", "photos.example.com", "tell", "on");
		const kept = f.db.select().from(appPublic).get();
		expect(kept).toMatchObject({ hostnameId: "h1", tellApp: true });
		expect(await f.printed("app-login", "public")).toBe(
			`photos.example.com\taudience ${kept?.passAudience}\ttold`,
		);
		expect(await f.printed("app-login", "show")).toContain(
			`photos.example.com\taudience ${kept?.passAudience}\ttold`,
		);
		await f.printed("app-login", "public", "photos.example.com", "tell", "off");
		expect(f.db.select().from(appPublic).get()?.tellApp).toBe(false);
		const lines = f.audited("app-login.public.changed on");
		expect(lines).toHaveLength(1);
		expect(lines[0]?.target).toBe("h1");
		expect(f.audited("app-login.public.changed off")).toHaveLength(1);
	});

	test("Tell the app is not switched on while sign-in to apps is off; off is always taken", async () => {
		const f = await apps({ features: "home,gateway" });
		publicName(f);
		const tell = (state: string) =>
			f.run("app-login", "public", "photos.example.com", "tell", state);
		f.err.length = 0;
		expect(await tell("on")).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain("add app-login to NEO_FEATURES");
		expect(f.db.select().from(appPublic).all()).toEqual([]);
		f.db.insert(appPublic).values({ hostnameId: "h1", tellApp: true }).run();
		expect(await tell("off")).toBe(EXIT.done);
		expect(f.db.select().from(appPublic).get()?.tellApp).toBe(false);
	});

	test("public refuses what may not be told, and says how a machine is confirmed", async () => {
		const f = await apps();
		publicName(f, {
			kind: "machine",
			stackId: null,
			machineId: "11111111-2222-4333-8444-555555555555",
			service: null,
			hostname: "nas.example.com",
		});
		const tell = ["app-login", "public", "nas.example.com", "tell", "on"];
		f.err.length = 0;
		expect(await f.run(...tell)).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain("--nothing-else-reaches-it");
		expect(f.db.select().from(appPublic).all()).toEqual([]);
		await f.printed(...tell, "--nothing-else-reaches-it");
		expect(await f.printed("app-login", "public")).toContain("\ttold");
		for (const argv of [
			["app-login", "public", "none.example.com", "tell", "on"],
			["app-login", "public", "nas.example.com", "tell", "maybe"],
			[
				"app-login",
				"public",
				"nas.example.com",
				"tell",
				"off",
				"--nothing-else-reaches-it",
			],
			["app-login", "public", "nas.example.com"],
		])
			expect(await f.run(...argv), argv.join(" ")).not.toBe(EXIT.done);
	});

	test("public says that the feature is off", async () => {
		const f = await apps({ features: "home,gateway" });
		publicName(f);
		f.err.length = 0;
		await f.printed("app-login", "public");
		expect(f.err.join("\n")).toContain("switched off");
	});
});

describe("neod app-login guest", () => {
	async function guests() {
		const dir = mkdtempSync(join(tmpdir(), "neo-cli-guest-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const made = await fixture({ NEO_FEATURES: "home,gateway,app-login" });
		setGatewayNames(made.db, "example.net");
		addStack(made.db, "immich");
		new RouteStore(made.db, () => T).put({
			owner: { kind: "stack", id: "immich" },
			label: "immich",
			upstream: {
				host: "172.30.1.2",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			auth: "login",
		});
		const printed = async (...argv: string[]) => {
			made.out.length = 0;
			expect(await made.run(...argv), made.err.join("\n")).toBe(EXIT.done);
			return made.out.join("\n");
		};
		await printed("app-login", "owner", "--email", "sam@example.com");
		const guest = (...argv: string[]) => printed("app-login", "guest", ...argv);
		const add = () =>
			guest(
				"add",
				"--name",
				"Robin",
				"--email",
				"robin@example.com",
				"--short",
				"robin",
			);
		const row = () =>
			made.db.select().from(appPerson).where(eq(appPerson.kind, "guest")).get();
		const apps = () => made.db.select().from(appAccess).all();
		const actions = () =>
			made.db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("guest."));
		return { ...made, printed, guest, add, row, apps, actions };
	}
	const LINK =
		/https:\/\/login\.[a-z.]*example\.net\/invite#([A-Za-z0-9_-]{43})/g;

	test("does not take a guest's e-mail for the owner, also a removed guest's", async () => {
		const f = await guests();
		await f.add();
		const take = () =>
			f.run("app-login", "owner", "--email", "Robin@example.com");
		for (const step of ["list", "remove"]) {
			if (step === "remove") await f.guest("remove", "robin");
			f.err.length = 0;
			expect(await take(), step).toBe(EXIT.failed);
			expect(f.err.join("\n"), step).toContain("A guest has this e-mail");
		}
		const owner = f.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get();
		expect(owner?.email).toBe("sam@example.com");
	});

	test("adds a guest and prints the link once", async () => {
		const f = await guests();
		const out = await f.add();
		const links = [...out.matchAll(LINK)];
		expect(links).toHaveLength(1);
		expect(f.row()).toMatchObject({
			shortName: "robin",
			email: "robin@example.com",
			displayName: "Robin",
			state: "invited",
		});
		expect(f.actions().map((r) => [r.action, r.actor])).toEqual([
			["guest.added", "cli"],
		]);
		const secret = links[0]?.[1] as string;
		expect(JSON.stringify(f.actions())).not.toContain(secret);
		expect(f.err.join()).not.toContain(secret);
	});

	test("makes a new link", async () => {
		const f = await guests();
		const first = [...(await f.add()).matchAll(LINK)][0]?.[1];
		const second = [...(await f.guest("link", "robin")).matchAll(LINK)][0]?.[1];
		expect(second).toBeDefined();
		expect(second).not.toBe(first);
	});

	test("switches off and on, removes and brings back", async () => {
		const f = await guests();
		await f.add();
		await f.guest("off", "robin");
		expect(f.row()?.state).toBe("off");
		await f.guest("on", "robin");
		expect(f.row()?.state).toBe("invited");
		await f.guest("remove", "robin");
		expect(f.row()?.state).toBe("removed");
		await f.guest("undo", "robin");
		expect(f.row()?.state).toBe("off");
	});

	test("says beside switching off and removing what lasts elsewhere", async () => {
		const f = await guests();
		await f.add();
		const lasting =
			"Switching someone off stops new sign-ins at once. A session that Cloudflare or an app already gave them lasts until it ends there: revoke it there as well (Cloudflare: Zero Trust, Users, Revoke).";
		expect(await f.guest("off", "robin")).toContain(lasting);
		expect(await f.guest("on", "robin")).not.toContain(lasting);
		expect(await f.guest("remove", "robin")).toContain(lasting);
		expect(await f.guest("undo", "robin")).not.toContain(lasting);
	});

	test("an app that is told a name is not given at an address that tells nothing", async () => {
		const f = await guests();
		await f.add();
		const uuid = "00000000-0000-4000-8000-000000000001";
		const owners = {
			vm: { kind: "machine", uuid },
			nas: { kind: "app", id: "nasappnasapp" },
		} as const;
		for (const [label, owner] of Object.entries(owners))
			new RouteStore(f.db, () => T).put({
				owner,
				label,
				upstream: {
					host: "172.30.1.9",
					port: 80,
					scheme: "http",
					tlsInsecure: false,
				},
				access: { kind: "any" },
				auth: "login",
			});
		const tellAt = (label: "vm" | "nas") =>
			saveClient(f.db, T, owners[label], {
				name: label,
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
				portsConfirmed: true,
			});
		await f.guest("give", "robin", "nas");
		await f.guest("off", "robin");
		tellAt("vm");
		// switching on: the guest still has the address
		expect(await f.run("app-login", "guest", "on", "robin")).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain(
			'Switch "Tell the app" on at nas too, or take nas from them.',
		);
		await f.guest("take", "robin", "nas");
		await f.guest("on", "robin");
		f.err.length = 0;
		expect(await f.run("app-login", "guest", "give", "robin", "nas")).toBe(
			EXIT.failed,
		);
		expect(f.err.join("\n")).toContain(
			"At vm the app knows who is there. At nas neod tells it no name",
		);
		expect(f.apps()).toEqual([]);
		tellAt("nas");
		await f.guest("give", "robin", "nas");
		expect(f.apps()).toHaveLength(1);
	});

	test("gives and takes an app by its address", async () => {
		const f = await guests();
		await f.add();
		await f.guest("give", "robin", "immich");
		expect(f.apps()).toHaveLength(1);
		expect(await f.guest("list")).toMatch(/immich/);
		await f.guest("take", "robin", "immich");
		expect(f.apps()).toEqual([]);
	});

	test("the list shows no secret", async () => {
		const f = await guests();
		const secret = [...(await f.add()).matchAll(LINK)][0]?.[1] as string;
		const listed = await f.guest("list");
		for (const text of ["robin", "robin@example.com", "Robin", "invited"])
			expect(listed).toContain(text);
		expect(listed).not.toContain(secret);
		expect(listed).not.toContain("invite#");
		expect(listed).not.toMatch(/[0-9a-f]{64}/);
	});

	test("the list prints a stored name as one plain field", async () => {
		const f = await guests();
		await f.add();
		f.db
			.update(appPerson)
			.set({ displayName: "Robin\u001b[2J" })
			.where(eq(appPerson.kind, "guest"))
			.run();
		const listed = await f.guest("list");
		expect(listed).not.toContain("\u001b");
		expect(listed).toContain("Robin\\u{1b}[2J");
	});

	test("take says taken only for a right that is gone, and takes both a name can stand for", async () => {
		const f = await guests();
		await f.guest(
			"add",
			"--name",
			"Robin Example",
			"--email",
			"robin@example.com",
			"--short",
			"robin",
		);
		f.err.length = 0;
		expect(await f.run("app-login", "guest", "take", "robin", "immich")).toBe(
			EXIT.failed,
		);
		expect(f.err.join("\n")).toContain(
			"was not given immich, so nothing was taken. Given: nothing.",
		);
		await f.guest("give", "robin", "immich");
		// the stack's name is switched off, and another address takes the name
		new RouteStore(f.db, () => T).remove({ kind: "stack", id: "immich" });
		new RouteStore(f.db, () => T).put({
			owner: { kind: "app", id: "otherimmich1" },
			label: "immich",
			upstream: {
				host: "192.168.1.40",
				port: 80,
				scheme: "http",
				tlsInsecure: false,
			},
			access: { kind: "any" },
			auth: "login",
		});
		expect(await f.guest("take", "robin", "immich")).toContain(
			"immich is taken from robin.",
		);
		expect(f.apps()).toEqual([]);
	});

	test("after a restore, switching on lists the passkeys of the backup, and one can be removed", async () => {
		const f = await guests();
		await f.add();
		const id = f.row()?.id as string;
		f.db
			.insert(appPasskey)
			.values({
				id: "old-phone",
				personId: id,
				credentialId: "c",
				publicKey: Buffer.from([1]),
				counter: 0,
				rpId: "example.net",
				name: "Old phone",
				createdAt: T,
			})
			.run();
		f.db
			.update(appPerson)
			.set({ state: "off", restoredAt: T })
			.where(eq(appPerson.id, id))
			.run();
		expect(await f.guest("list")).toContain("passkeys as in the backup");
		const on = await f.guest("on", "robin");
		expect(on).toContain("as they were in the backup");
		expect(on).toContain("old-phone  Old phone");
		expect(on).toContain("app-login guest passkey-remove robin <id>");
		expect(await f.guest("on", "robin")).not.toContain("backup");
		await f.guest("passkey-remove", "robin", "old-phone");
		expect(f.db.select().from(appPasskey).all()).toEqual([]);
	});

	test("an address that is switched off is listed, and can be taken by its name", async () => {
		const f = await guests();
		await f.add();
		await f.guest("give", "robin", "immich");
		new RouteStore(f.db, () => T).remove({ kind: "stack", id: "immich" });
		expect(await f.guest("list")).toContain("immich (switched off)");
		await f.guest("take", "robin", "immich");
		expect(f.apps()).toEqual([]);
	});

	test("with sign-in off it takes access away and gives none", async () => {
		const f = await guests();
		await f.add();
		const run = (...argv: string[]) => {
			f.out.length = 0;
			return f.runWith(
				{ NEO_FEATURES: "home,gateway" },
				"app-login",
				"guest",
				...argv,
			);
		};
		for (const argv of [
			["add", "--name", "Kim", "--email", "kim@example.com", "--short", "kim"],
			["link", "robin"],
			["give", "robin", "immich"],
			["on", "robin"],
			["undo", "robin"],
		]) {
			f.err.length = 0;
			expect(await run(...argv), argv.join(" ")).toBe(EXIT.failed);
			expect(f.err.join("\n"), argv.join(" ")).toContain(
				"Nothing was changed.",
			);
		}
		expect(f.apps()).toEqual([]);
		// given while sign-in was on, to be taken while it is off
		f.out.length = 0;
		await f.guest("give", f.row()?.shortName as string, "immich");
		for (const argv of [
			["list"],
			["take", "robin", "immich"],
			["off", "robin"],
			["remove", "robin"],
		])
			expect(await run(...argv), argv.join(" ")).toBe(EXIT.done);
		expect(f.row()?.state).toBe("removed");
	});

	test("says who or what is missing", async () => {
		const f = await guests();
		await f.add();
		for (const argv of [
			["off", "kim"],
			["give", "robin", "nothing"],
			["link", "sam"],
		]) {
			f.err.length = 0;
			expect(await f.run("app-login", "guest", ...argv)).toBe(EXIT.failed);
			expect(f.err.join()).toMatch(/There is no /);
		}
		expect(f.apps()).toEqual([]);
	});

	test("usage names the commands", async () => {
		const f = await guests();
		for (const argv of [
			[],
			["nonsense"],
			["add", "--name", "Robin"],
			["add", "--name", "Robin", "--name", "Kim", "--short", "a"],
			["off"],
			["give", "robin"],
			["list", "extra"],
		]) {
			f.err.length = 0;
			expect(await f.run("app-login", "guest", ...argv), argv.join(" ")).toBe(
				EXIT.usage,
			);
			expect(f.err[0]).toContain("app-login guest add");
		}
		expect(f.row()).toBeUndefined();
	});
});

describe("neo gateway other-neod", () => {
	const HOST = "neo.lab2.example.com";

	async function published() {
		const made = await fixture();
		setGatewayNames(made.db, "example.com");
		const routes = new RouteStore(made.db, () => T);
		const put = (
			id: string,
			label: string,
			scheme: "http" | "https" = "https",
		) =>
			routes.put({
				owner: { kind: "app", id },
				label,
				upstream: {
					host: "192.168.1.11",
					port: 443,
					scheme,
					tlsInsecure: false,
				},
				access: { kind: "any" },
			});
		const marks = () => made.db.select().from(gatewayNeod).all();
		const actions = () =>
			made.db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("gateway.other-neod"))
				.map((r) => [r.actor, r.action, r.target]);
		return { ...made, put, marks, actions };
	}

	test("an address that guests have is marked only with --yes", async () => {
		const { db, put, run, err, marks } = await published();
		put("secondsecond", "second");
		db.insert(appPerson)
			.values({
				id: "a".repeat(32),
				kind: "guest",
				shortName: "robin",
				state: "active",
				createdAt: T,
				updatedAt: T,
			})
			.run();
		db.insert(appAccess)
			.values({
				personId: "a".repeat(32),
				ownerKind: "app",
				ownerRef: "secondsecond",
				createdAt: T,
			})
			.run();
		const mark = ["gateway", "other-neod", "second", "--host", HOST];
		expect(await run(...mark)).toBe(EXIT.failed);
		expect(err.join("\n")).toContain("1 guest was given second.");
		expect(err.join("\n")).toContain("--yes");
		expect(marks()).toEqual([]);
		expect(await run(...mark, "--yes")).toBe(EXIT.done);
		expect(marks()).toHaveLength(1);
	});

	/** `second` and `photos` lead to one app and ask for sign-in; `second` is marked as another neod. */
	async function marked(tells: "second" | "photos", guestAt?: string) {
		const made = await published();
		for (const label of ["second", "photos"])
			new RouteStore(made.db, () => T).put({
				owner: { kind: "app", id: `${label}${label}` },
				label,
				upstream: {
					host: "192.168.1.11",
					port: 443,
					scheme: "https",
					tlsInsecure: false,
				},
				access: { kind: "any" },
				auth: "login",
			});
		saveClient(
			made.db,
			T,
			{ kind: "app", id: `${tells}${tells}` },
			{
				name: tells,
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
				portsConfirmed: true,
			},
		);
		markOtherNeod(made.db, T, { kind: "app", id: "secondsecond" }, HOST);
		if (guestAt) {
			made.db
				.insert(appPerson)
				.values({
					id: "a".repeat(32),
					kind: "guest",
					shortName: "robin",
					email: "robin@example.com",
					displayName: "Robin",
					state: "active",
					createdAt: T,
					updatedAt: T,
				})
				.run();
			made.db
				.insert(appAccess)
				.values({
					personId: "a".repeat(32),
					ownerKind: "app",
					ownerRef: `${guestAt}${guestAt}`,
					createdAt: T,
				})
				.run();
		}
		const unmark = () => made.run("gateway", "other-neod", "second", "off");
		const take = (label: string) =>
			made.run("app-login", "guest", "take", "robin", label);
		return { ...made, unmark, take };
	}

	test("an address that tells nothing is not unmarked while a guest has it beside a told one", async () => {
		const f = await marked("photos", "second");
		expect(await f.unmark()).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain(
			"At photos the app knows who is there. Without the mark neod tells second no name, and a guest has it",
		);
		expect(f.err.join("\n")).toContain(
			'sudo neo app-login guest take <short name> second), or switch "Tell the app" off at photos.',
		);
		expect(f.marks()).toHaveLength(1);
		expect(await f.take("second")).toBe(EXIT.done);
		expect(await f.unmark()).toBe(EXIT.done);
		expect(f.marks()).toEqual([]);
	});

	test("an address that would tell is not unmarked while a guest has a second one that does not", async () => {
		const f = await marked("second", "photos");
		expect(await f.unmark()).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain(
			"At photos neod tells the app no name, and a guest has that address",
		);
		expect(f.marks()).toHaveLength(1);
		expect(await f.take("photos")).toBe(EXIT.done);
		expect(await f.unmark()).toBe(EXIT.done);
	});

	test("an address that would tell is not unmarked beside a public name for anyone", async () => {
		const f = await marked("second");
		f.db
			.insert(publicHostname)
			.values({
				id: "h9",
				kind: "machine",
				machineId: "00000000-0000-4000-8000-000000000001",
				machineHost: "192.168.1.11",
				hostname: "open.example.com",
				zone: "example.com",
				port: 443,
				enabled: true,
				access: { mode: "public" },
				createdAt: T,
			})
			.run();
		expect(await f.unmark()).toBe(EXIT.failed);
		expect(f.err.join("\n")).toContain(
			"open.example.com is a public address for anyone and leads to the same app",
		);
		expect(f.marks()).toHaveLength(1);
	});

	test("an address is marked, told what to do there, and unmarked", async () => {
		const { put, run, out, marks, actions } = await published();
		put("secondsecond", "second");
		expect(await run("gateway", "other-neod", "second", "--host", HOST)).toBe(
			EXIT.done,
		);
		expect(marks()).toMatchObject([
			{ ownerKind: "app", ownerRef: "secondsecond", host: HOST },
		]);
		expect(out.join("\n")).toContain(
			"sudo neo gateway also-at https://second.lab.example.com",
		);
		expect(await run("gateway", "other-neod", "second", "off")).toBe(EXIT.done);
		expect(marks()).toEqual([]);
		expect(actions()).toEqual([
			["cli", "gateway.other-neod on", "second"],
			["cli", "gateway.other-neod off", "second"],
		]);
	});

	test("an address that tells its app who signed in is marked only with --yes", async () => {
		const { db, put, run, err, marks } = await published();
		put("secondsecond", "second");
		saveClient(
			db,
			T,
			{ kind: "app", id: "secondsecond" },
			{
				name: "Photos",
				policy: { ...DEFAULT_LOGIN_POLICY, tellApp: true },
				enabled: true,
			},
		);
		expect(await run("gateway", "other-neod", "second", "--host", HOST)).toBe(
			EXIT.failed,
		);
		expect(marks()).toEqual([]);
		expect(err.join("\n")).toContain("no name for anybody, guests included");
		expect(err.join("\n")).toContain("--yes");
		expect(
			await run("gateway", "other-neod", "second", "--host", HOST, "--yes"),
		).toBe(EXIT.done);
		expect(marks()).toHaveLength(1);
	});

	test("status shows what is marked and which other addresses the panel answers to", async () => {
		const { put, run, out } = await published();
		put("secondsecond", "second");
		await run("gateway", "other-neod", "second", "--host", HOST);
		await run("gateway", "also-at", "https://elsewhere.example.org");
		out.length = 0;
		expect(await run("gateway", "status")).toBe(EXIT.done);
		expect(out.join("\n")).toContain(
			`other neod: https://second.lab.example.com leads to ${HOST}`,
		);
		expect(out.join("\n")).toContain(
			"panel also answers to: https://elsewhere.example.org",
		);
	});

	test("unmarking says when it holds and what to do on the other server", async () => {
		const { db, put, run, out } = await published();
		put("secondsecond", "second");
		await run("gateway", "other-neod", "second", "--host", HOST);
		out.length = 0;
		await run("gateway", "other-neod", "second", "off");
		expect(out.join("\n")).toContain("until the gateway has loaded the change");
		expect(out.join("\n")).toContain(
			"sudo neo gateway also-at off https://second.lab.example.com",
		);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "gateway.other-neod on")
				.map((r) => r.detail),
		).toEqual([{ host: HOST }]);
	});

	test("what cannot be another neod is refused and nothing is stored", async () => {
		const { put, run, err, marks } = await published();
		put("plainplainpl", "plain", "http");
		put("secondsecond", "second");
		for (const argv of [
			["nothing", "--host", HOST],
			["plain", "--host", HOST],
			["second", "--host", "192.168.1.11"],
			["second", "--host", "neo.lab.example.com"],
			["second", "--host", `https://${HOST}`],
			["second", "--host", `${HOST}:443`],
		])
			expect(await run("gateway", "other-neod", ...argv), argv.join(" ")).toBe(
				EXIT.failed,
			);
		for (const argv of [
			["second"],
			["second", "on"],
			["second", "--host"],
			["second", HOST],
			["second", "--host", HOST, "--force"],
		])
			expect(await run("gateway", "other-neod", ...argv), argv.join(" ")).toBe(
				EXIT.usage,
			);
		expect(err.join("\n")).toContain("no address named nothing");
		expect(err.join("\n")).toContain("https");
		expect(marks()).toEqual([]);
	});

	test("also-at adds and removes another address of this panel", async () => {
		const { db, run, out, err } = await published();
		const url = "https://second.lab.example.com";
		expect(await run("gateway", "also-at", url)).toBe(EXIT.done);
		expect(readAlsoAt(db)).toEqual([url]);
		for (const bad of ["http://second.lab.example.com", `${url}/panel`])
			expect(await run("gateway", "also-at", bad), bad).toBe(EXIT.failed);
		expect(err.join("\n")).toContain("https");
		expect(await run("gateway", "also-at", "off", url)).toBe(EXIT.done);
		expect(readAlsoAt(db)).toEqual([]);
		expect(await run("gateway", "also-at")).toBe(EXIT.usage);
		expect(await run("gateway", "also-at", "off")).toBe(EXIT.failed);
		expect(out.join("\n")).toContain(url);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action.startsWith("gateway.also-at"))
				.map((r) => [r.action, r.target]),
		).toEqual([
			["gateway.also-at add", url],
			["gateway.also-at remove", url],
		]);
	});
});

describe("neod app-login provider", () => {
	const ON = "home,gateway,app-login,app-login.provider";
	const REDIRECT = "https://photos.example.com/callback";

	async function provider(features = ON) {
		const dir = mkdtempSync(join(tmpdir(), "neo-cli-provider-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const keyPath = join(dir, "secret.key");
		generateKeyFile(keyPath);
		const made = await fixture({
			NEO_SECRET_KEY: keyPath,
			NEO_FEATURES: features,
		});
		setGatewayNames(made.db, "example.net");
		made.db
			.update(appPerson)
			.set({ email: "sam@example.com", shortName: "sam" })
			.where(eq(appPerson.kind, "owner"))
			.run();
		made.db
			.insert(appPerson)
			.values({
				id: "guest-robin",
				kind: "guest",
				shortName: "robin",
				email: "robin@example.com",
				state: "active",
				createdAt: 1,
				updatedAt: 1,
			})
			.run();
		const run = (...argv: string[]) =>
			made.run("app-login", "provider", ...argv);
		const printed = async (...argv: string[]) => {
			made.out.length = 0;
			expect(await run(...argv), made.err.join("\n")).toBe(EXIT.done);
			return made.out.join("\n");
		};
		const clients = () => made.db.select().from(oidcClient).all();
		const add = async () => {
			const said = await printed(
				"client",
				"add",
				"Photos",
				"--redirect",
				REDIRECT,
			);
			return {
				id: /id:\s+(\S+)/.exec(said)?.[1] as string,
				secret: /secret:\s+(\S+)/.exec(said)?.[1] as string,
			};
		};
		const records = createRecords(made.db, () => T);
		const signedIn = (who: string, client: string) => {
			records.upsert(
				"AccessToken",
				`t-${who}`,
				{ accountId: who, clientId: client },
				300,
			);
			return () => records.find("AccessToken", `t-${who}`) !== null;
		};
		return { ...made, run, printed, clients, add, signedIn };
	}

	test("an app is added with its secret printed once; no list shows a secret", async () => {
		const p = await provider();
		const app = await p.add();
		expect(app.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const list = await p.printed("client", "list");
		expect(list).toContain(app.id);
		expect(list).toContain("Photos");
		expect(list).toContain(REDIRECT);
		expect(list).not.toContain(app.secret);
		expect(await p.printed("show")).not.toContain(app.secret);
		const next = /secret:\s+(\S+)/.exec(
			await p.printed("client", "secret", app.id),
		)?.[1];
		expect(next).not.toBe(app.secret);
		expect(await p.printed("client", "add-cloudflare", "home")).toContain(
			"secret:",
		);
		expect(await p.printed("client", "list")).toContain(
			"https://home.cloudflareaccess.com/cdn-cgi/access/callback",
		);
		await p.printed("client", "remove", app.id);
		expect(p.clients()).toHaveLength(1);
	});

	test("an app whose login method neod keeps at Cloudflare gets its new secret in the panel only", async () => {
		const p = await provider();
		const app = await p.add();
		p.db
			.insert(setting)
			.values({
				key: "signin-cloudflare-method",
				value: {
					clientId: app.id,
					accountId: "a",
					idpId: "i",
					name: "neod neo-host",
					host: "signin.example.net",
					machine: "m",
				},
				updatedAt: 1,
			})
			.run();
		expect(await p.run("client", "secret", app.id)).toBe(EXIT.failed);
		expect(p.err.join("\n")).toContain("Sign-in from outside");
		expect(await p.printed("client", "remove", app.id)).toContain("Cloudflare");
	});

	test("a guest is given an app and it is taken again, ending what was open; signout ends it too", async () => {
		const p = await provider();
		const app = await p.add();
		await p.printed("client", "give", app.id, "robin");
		expect(await p.printed("client", "list")).toContain("robin");
		let open = p.signedIn("guest-robin", app.id);
		await p.printed("client", "take", app.id, "robin");
		expect(open()).toBe(false);
		open = p.signedIn("guest-robin", app.id);
		await p.printed("signout", "robin");
		expect(open()).toBe(false);
		expect(await p.run("signout", "nobody")).toBe(EXIT.failed);
		expect(await p.run("client", "give", app.id, "nobody")).toBe(EXIT.failed);
		expect(await p.run("client", "remove", "unknown")).toBe(EXIT.failed);
	});

	test("the owner's outside passkeys are listed and removed", async () => {
		const p = await provider();
		const owner = p.db
			.select()
			.from(appPerson)
			.where(eq(appPerson.kind, "owner"))
			.get()?.id as string;
		expect(await p.printed("passkey", "list")).toContain("no passkey");
		p.db
			.insert(appPasskey)
			.values({
				id: "key-1",
				personId: owner,
				credentialId: "c1",
				publicKey: Buffer.from([1]),
				counter: 0,
				rpId: "example.net",
				name: "Laptop",
				createdAt: T,
			})
			.run();
		expect(await p.printed("passkey", "list")).toContain("key-1  Laptop");
		await p.printed("passkey", "remove", "key-1");
		expect(p.db.select().from(appPasskey).all()).toEqual([]);
		expect(await p.run("passkey", "remove", "key-1")).toBe(EXIT.failed);
	});

	test("rotate-key lists a new key; --now makes it sign at once", async () => {
		const p = await provider();
		const keys = () => p.db.select().from(oidcKey).all();
		await p.printed("rotate-key", "--now");
		expect(keys()).toHaveLength(1);
		expect(await p.printed("rotate-key")).toContain("signs from");
		expect(keys()).toHaveLength(2);
		expect(await p.printed("rotate-key", "--now")).toContain("signs now");
		expect(keys()).toHaveLength(1);
	});

	test("show says the name and the three addresses once a name is published", async () => {
		const p = await provider();
		expect(await p.printed("show")).toContain("not published");
		p.db
			.insert(publicHostname)
			.values({
				id: "s1",
				kind: "signin",
				hostname: "signin.example.net",
				zone: "example.net",
				access: { mode: "public" },
				dnsState: "ok",
				createdAt: T,
			})
			.run();
		const said = await p.printed("show");
		for (const path of ["authorize", "token", "jwks"])
			expect(said).toContain(`https://signin.example.net/${path}`);
	});

	test("check says what answers at the public name", async () => {
		const p = await provider();
		expect(await p.run("check")).toBe(EXIT.failed);
		p.db
			.insert(publicHostname)
			.values({
				id: "s1",
				kind: "signin",
				hostname: "signin.example.net",
				zone: "example.net",
				access: { mode: "public" },
				dnsState: "ok",
				createdAt: T,
			})
			.run();
		const asked: string[] = [];
		let answer = () =>
			new Response('{"issuer":"https://signin.example.net","keys":[]}', {
				status: 200,
			});
		vi.stubGlobal("fetch", async (url: string) => {
			asked.push(url);
			return answer();
		});
		try {
			const good = await p.printed("check");
			expect(asked).toEqual([
				"https://signin.example.net/.well-known/openid-configuration",
				"https://signin.example.net/jwks",
			]);
			expect(good).toContain("200");

			answer = () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://home.cloudflareaccess.com/x?meta=y" },
				});
			expect(await p.run("check")).toBe(EXIT.failed);
			expect(p.err.join("\n")).toContain("Cloudflare Access");
			expect(p.err.join("\n")).not.toContain("meta=y");

			answer = () => new Response("down", { status: 502 });
			expect(await p.run("check")).toBe(EXIT.failed);
			expect(p.err.join("\n")).toContain("502");

			answer = () => {
				throw new Error("getaddrinfo ENOTFOUND signin.example.net");
			};
			expect(await p.run("check")).toBe(EXIT.failed);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	test("with the feature off the commands give nothing and say so; taking away still works", async () => {
		const p = await provider("home,gateway,app-login");
		for (const argv of [
			["client", "add", "Photos", "--redirect", REDIRECT],
			["client", "add-cloudflare", "home"],
			["client", "give", "x", "robin"],
			["client", "secret", "x"],
			["rotate-key"],
		]) {
			expect(await p.run(...argv), argv.join(" ")).toBe(EXIT.failed);
		}
		expect(p.err.join("\n")).toContain(
			"add app-login.provider to NEO_FEATURES",
		);
		expect(p.err.join("\n")).toContain("Nothing was changed.");
		expect(p.clients()).toEqual([]);
		const open = p.signedIn("guest-robin", "x");
		await p.printed("signout", "robin");
		expect(open()).toBe(false);
		await p.printed("client", "list");
		await p.printed("passkey", "list");
	});

	test("usage names the commands", async () => {
		const p = await provider();
		for (const argv of [
			[],
			["client"],
			["client", "add", "Photos"],
			["client", "add", "Photos", "--redirect"],
			["client", "give", "x"],
			["passkey"],
			["rotate-key", "--force"],
			["nothing"],
		]) {
			p.err.length = 0;
			expect(await p.run(...argv), argv.join(" ")).toBe(EXIT.usage);
			expect(p.err.join("\n")).toContain("app-login provider");
		}
	});

	test("says beside giving the Cloudflare app who decides there", async () => {
		const p = await provider();
		const added = await p.printed("client", "add-cloudflare", "example-team");
		const id = /id:\s+(\S+)/.exec(added)?.[1] as string;
		const sentence =
			"Who may open which address is then decided by your policies at Cloudflare, not by neod. Write none that lets in anybody who signed in this way.";
		expect(added).toContain(sentence);
		expect(await p.printed("client", "give", id, "robin")).toContain(sentence);
		const { id: own } = await p.add();
		expect(await p.printed("client", "give", own, "robin")).not.toContain(
			sentence,
		);
	});

	test("shows the passkeys that wait after a restore, and confirms them", async () => {
		const p = await provider();
		p.db
			.insert(appPasskey)
			.values({
				id: "key-1",
				personId: p.db
					.select()
					.from(appPerson)
					.where(eq(appPerson.kind, "owner"))
					.get()?.id as string,
				credentialId: "c",
				publicKey: Buffer.from("x"),
				counter: 0,
				rpId: "example.net",
				name: "Laptop",
				createdAt: 1,
			})
			.run();
		p.db
			.update(appPerson)
			.set({ restoredAt: 2 })
			.where(eq(appPerson.kind, "owner"))
			.run();
		expect(await p.printed("passkey", "list")).toMatch(
			/Laptop.*waits since a restore.*passkey confirm/s,
		);
		expect(await p.printed("passkey", "confirm")).toContain("works again");
		expect(await p.printed("passkey", "list")).not.toContain("waits");
	});
});

describe("neo signin sign-out-database", () => {
	test("signs everybody out in the file it names, and nothing in the database in use", async () => {
		const f = await fixture();
		createDevices(f.db, () => T).issue("Chrome on Linux", "cli", false);
		const { cookie } = await loginSession(f.auth, OLD, "1.1.1.1");
		const copy = `${f.db.$client.name}.copy`;
		await f.db.$client.backup(copy);
		expect(await f.run("signin", "sign-out-database", copy)).toBe(EXIT.done);
		expect(f.auth.validate(cookie, "lan")).not.toBeNull();
		const restored = openDb(copy);
		cleanup.push(() => restored.$client.close());
		const count = (query: string) =>
			restored.$client.prepare(`select count(*) from ${query}`).pluck().get();
		expect(count("session where revoked_at is null")).toBe(0);
		expect(count("login_device where revoked_at is null")).toBe(0);
	});

	test("a file without the newer tables is signed out all the same", async () => {
		const f = await fixture();
		const old = `${f.db.$client.name}.old`;
		const made = openDb(old);
		made.$client.exec(
			`create table session (id text primary key, revoked_at integer);
			 insert into session (id) values ('s');`,
		);
		made.$client.close();
		expect(await f.run("signin", "sign-out-database", old)).toBe(EXIT.done);
		const read = openDb(old);
		cleanup.push(() => read.$client.close());
		expect(
			read.$client.prepare("select revoked_at from session").pluck().get(),
		).toBeGreaterThanOrEqual(T);
	});

	test("a file it cannot sign out in is exit 1 with the code, and no file is made", async () => {
		const f = await fixture();
		const none = `${f.db.$client.name}.none`;
		expect(await f.run("signin", "sign-out-database", none)).toBe(EXIT.failed);
		expect(f.err).toEqual(["Nobody was signed out: ENOENT."]);
		expect(existsSync(none)).toBe(false);
		expect(await f.run("signin", "sign-out-database")).toBe(EXIT.usage);
		expect(await f.run("signin", "sign-out-database", none, "x")).toBe(
			EXIT.usage,
		);
	});
});

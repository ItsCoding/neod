import {
	type ChildProcess,
	execFile,
	execFileSync,
	spawn,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, knownHost } from "../db/schema.js";
import { createSshIdentity, isHostKeyChanged } from "./identity.js";
import { generateKey, listKeys, type VaultEnv } from "./keys.js";
import { listKnownHosts, removeKnownHost } from "./knownhosts.js";

const run = promisify(execFile);
const T0 = 1_800_000_000_000;
const WHO = { actor: "owner" };

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	delete process.env.RUNTIME_DIRECTORY;
});

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "neo-identity-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function setup(withKey = true) {
	const db = openDb(":memory:");
	cleanup.push(() => void db.$client.close());
	runMigrations(db);
	const clock = { t: T0 };
	const base = scratch();
	const env: VaultEnv = { db, dataKey: randomBytes(32), now: () => clock.t };
	if (withKey) generateKey(env, WHO, { name: "default-key" });
	return {
		db,
		env,
		clock,
		base,
		identity: createSshIdentity({ ...env, baseDir: base }),
	};
}

const mode = (path: string) => statSync(path).mode & 0o777;

/** A host key line as ssh writes it: `<pattern> <type> <base64>`. */
function hostKeyLine(pattern: string, type: "ed25519" | "ecdsa" = "ed25519") {
	const file = join(scratch(), "hk");
	execFileSync("ssh-keygen", [
		"-q",
		"-t",
		type,
		"-N",
		"",
		"-C",
		"",
		"-f",
		file,
	]);
	const [keyType, blob] = readFileSync(`${file}.pub`, "utf8").trim().split(" ");
	return { line: `${pattern} ${keyType} ${blob}\n`, keyType, blob };
}

const TARGET = { host: "localhost", port: 2222, user: "user" };

describe("open", () => {
	test("makes a 0700 directory with 0600 files under the base directory", async () => {
		const { identity, base } = setup();
		const opened = await identity.open(TARGET);
		const dir = join(opened.keyFile, "..");
		expect(dir.startsWith(base)).toBe(true);
		expect(mode(dir)).toBe(0o700);
		expect(mode(opened.keyFile)).toBe(0o600);
		expect(mode(opened.knownHostsFile)).toBe(0o600);
		expect(readFileSync(opened.knownHostsFile, "utf8")).toBe("");
		expect(readFileSync(opened.keyFile, "utf8")).toContain(
			"BEGIN OPENSSH PRIVATE KEY",
		);
		// ssh itself reads the key back.
		execFileSync("ssh-keygen", ["-y", "-f", opened.keyFile]);
		await opened.dispose();
	});

	test("files are 0600 even under a permissive umask", async () => {
		const { identity } = setup();
		const before = process.umask(0);
		try {
			const opened = await identity.open(TARGET);
			expect(mode(opened.keyFile)).toBe(0o600);
			expect(mode(opened.knownHostsFile)).toBe(0o600);
			expect(mode(join(opened.keyFile, ".."))).toBe(0o700);
			await opened.dispose();
		} finally {
			process.umask(before);
		}
	});

	test("RUNTIME_DIRECTORY is the base when set (first entry of the list)", async () => {
		const { env } = setup();
		const runtime = scratch();
		process.env.RUNTIME_DIRECTORY = `${runtime}:/elsewhere`;
		const opened = await createSshIdentity(env).open(TARGET);
		expect(opened.keyFile.startsWith(runtime)).toBe(true);
		await opened.dispose();
	});

	test("lends the default key, stamps lastUsedAt and audits the use", async () => {
		const { db, env, identity, clock } = setup();
		generateKey(env, WHO, { name: "other" });
		clock.t += 1234;
		const opened = await identity.open(TARGET);
		expect(listKeys(env).find((k) => k.isDefault)?.lastUsedAt).toBe(T0 + 1234);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("ssh-key.used");
		await opened.dispose();
	});

	test("without a key it fails with UNAVAILABLE and leaves nothing behind", async () => {
		const { identity, base } = setup(false);
		await expect(identity.open(TARGET)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(readdirSync(base)).toEqual([]);
	});

	test.each([
		"",
		"a b",
		"a\nb",
		"a,b",
		"*.example",
		"!x",
		"|1|salt|hash",
		"[::1]",
		"#c",
		"a\tb",
		"x".repeat(256),
	])("refuses the hostile host %j and leaves nothing behind", async (host) => {
		const { identity, base } = setup();
		await expect(identity.open({ ...TARGET, host })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(readdirSync(base)).toEqual([]);
	});

	test("refuses a port outside 1..65535", async () => {
		const { identity } = setup();
		for (const port of [0, 65536, 1.5, -1]) {
			await expect(identity.open({ ...TARGET, port })).rejects.toMatchObject({
				code: "INVALID",
			});
		}
	});
});

describe("dispose", () => {
	test("removes the files and the directory, and is idempotent", async () => {
		const { identity, base } = setup();
		const opened = await identity.open(TARGET);
		await opened.dispose();
		await opened.dispose();
		expect(existsSync(opened.keyFile)).toBe(false);
		expect(existsSync(opened.knownHostsFile)).toBe(false);
		expect(readdirSync(base)).toEqual([]);
	});

	test("overwrites the key before removing it", async () => {
		const { identity } = setup();
		const opened = await identity.open(TARGET);
		// Keep a second hard link: the overwrite shows through it after the unlink.
		const link = join(scratch(), "kept");
		const { linkSync } = await import("node:fs");
		linkSync(opened.keyFile, link);
		const size = statSync(link).size;
		await opened.dispose();
		expect(readFileSync(link).equals(Buffer.alloc(size))).toBe(true);
	});

	test("removes everything even when recording fails", async () => {
		const { db, identity, base } = setup();
		const opened = await identity.open(TARGET);
		writeFileSync(opened.knownHostsFile, hostKeyLine("[localhost]:2222").line);
		db.$client.exec("drop table known_host");
		await expect(opened.dispose()).rejects.toThrow();
		expect(readdirSync(base)).toEqual([]);
		// The failure is not repeated, and the files stay gone.
		await expect(opened.dispose()).rejects.toThrow();
	});

	test("removes everything when the files were already deleted", async () => {
		const { identity, base } = setup();
		const opened = await identity.open(TARGET);
		rmSync(opened.knownHostsFile);
		await opened.dispose();
		expect(readdirSync(base)).toEqual([]);
	});
});

describe("trust on first use", () => {
	test("a new host key is recorded once and seeded into the next known_hosts", async () => {
		const { db, identity, clock } = setup();
		const first = await identity.open(TARGET);
		const seen = hostKeyLine("[localhost]:2222");
		writeFileSync(first.knownHostsFile, seen.line);
		clock.t += 10;
		await first.dispose();

		const rows = listKnownHosts(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			host: "localhost",
			port: 2222,
			keyType: "ssh-ed25519",
			firstSeenAt: T0 + 10,
		});
		expect(rows[0]?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);

		const second = await identity.open(TARGET);
		expect(readFileSync(second.knownHostsFile, "utf8")).toBe(
			`[localhost]:2222 ssh-ed25519 ${seen.blob}\n`,
		);
		// ssh would add nothing new; the same line again must not duplicate or move firstSeenAt.
		clock.t += 10;
		writeFileSync(second.knownHostsFile, seen.line);
		await second.dispose();
		expect(listKnownHosts(db)).toEqual(rows);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.filter((r) => r.action === "known-host.added"),
		).toHaveLength(1);
	});

	test("port 22 is seeded as the bare host, other hosts get nothing", async () => {
		const { identity } = setup();
		const a = await identity.open({ ...TARGET, host: "Example.COM", port: 22 });
		writeFileSync(a.knownHostsFile, hostKeyLine("example.com").line);
		await a.dispose();
		const b = await identity.open({ ...TARGET, host: "example.com", port: 22 });
		expect(readFileSync(b.knownHostsFile, "utf8")).toMatch(
			/^example\.com ssh-ed25519 \S+\n$/,
		);
		await b.dispose();
		const c = await identity.open({
			...TARGET,
			host: "example.com",
			port: 2200,
		});
		expect(readFileSync(c.knownHostsFile, "utf8")).toBe("");
		await c.dispose();
	});

	test("hashed host fields, several key types and junk lines are handled", async () => {
		const { db, identity } = setup();
		const opened = await identity.open(TARGET);
		const ed = hostKeyLine("|1|c2FsdA==|aGFzaA==", "ed25519");
		const ec = hostKeyLine("[localhost]:2222", "ecdsa");
		const forged = `[localhost]:2222 ssh-rsa ${ed.blob}\n`;
		writeFileSync(
			opened.knownHostsFile,
			[
				"# a comment\n",
				"\n",
				`@cert-authority * ${ed.keyType} ${ed.blob}\n`,
				`@revoked [localhost]:2222 ${ec.keyType} ${ec.blob}\n`,
				"garbage line\n",
				"[localhost]:2222 ssh-ed25519 !!!notbase64\n",
				forged,
				ed.line,
				ec.line,
			].join(""),
		);
		await opened.dispose();
		expect(listKnownHosts(db).map((r) => r.keyType)).toEqual(
			[ec.keyType, ed.keyType].sort(),
		);
	});

	test("remove forgets a host; NOT_FOUND for an unknown one", async () => {
		const { db, identity, clock } = setup();
		const opened = await identity.open(TARGET);
		writeFileSync(opened.knownHostsFile, hostKeyLine("[localhost]:2222").line);
		await opened.dispose();
		expect(() => removeKnownHost(db, clock.t, WHO, "localhost", 22)).toThrow(
			/No such/,
		);
		removeKnownHost(db, clock.t, WHO, "LOCALHOST", 2222);
		expect(db.select().from(knownHost).all()).toEqual([]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("known-host.removed");
	});
});

describe("isHostKeyChanged", () => {
	test("recognises ssh's refusal, not other failures", () => {
		const refusal = [
			"@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
			"@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
			"Host key for [localhost]:2222 has changed and you have requested strict checking.",
			"Host key verification failed.",
		].join("\n");
		expect(isHostKeyChanged(refusal)).toBe(true);
		expect(
			isHostKeyChanged(
				"Host key for localhost has changed and you have requested strict checking.",
			),
		).toBe(true);
		expect(isHostKeyChanged("Permission denied (publickey).")).toBe(false);
		expect(
			isHostKeyChanged(
				"ssh: connect to host localhost port 22: Connection refused",
			),
		).toBe(false);
		expect(isHostKeyChanged("")).toBe(false);
	});
});

// A throw-away sshd on a loopback port; no login is possible or needed, the host key check happens first.
const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd"].find((p) => existsSync(p));

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
		server.on("error", reject);
	});
}

async function startSshd(port: number): Promise<ChildProcess> {
	const dir = scratch();
	const hostKey = join(dir, "hk");
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey]);
	const config = join(dir, "cfg");
	writeFileSync(
		config,
		`Port ${port}\nListenAddress 127.0.0.1\nHostKey ${hostKey}\nPidFile none\nUsePAM no\n`,
	);
	const child = spawn(SSHD as string, ["-D", "-e", "-f", config], {
		stdio: ["ignore", "ignore", "pipe"],
	});
	cleanup.push(() => void child.kill());
	await new Promise<void>((resolve, reject) => {
		let seen = "";
		child.stderr?.on("data", (chunk: Buffer) => {
			seen += chunk.toString();
			if (seen.includes("Server listening")) resolve();
		});
		child.on("exit", () => reject(new Error(`sshd did not start: ${seen}`)));
	});
	return child;
}

async function stop(child: ChildProcess) {
	const exited = new Promise((resolve) => child.once("exit", resolve));
	child.kill();
	await exited;
}

const sshArgs = (
	opened: { keyFile: string; knownHostsFile: string },
	port: number,
	extra: string[] = [],
) => [
	"-o",
	"IdentitiesOnly=yes",
	"-o",
	"StrictHostKeyChecking=accept-new",
	"-o",
	`UserKnownHostsFile=${opened.knownHostsFile}`,
	"-o",
	"GlobalKnownHostsFile=/dev/null",
	"-o",
	"BatchMode=yes",
	"-o",
	"CheckHostIP=no",
	"-o",
	"ConnectTimeout=10",
	...extra,
	"-i",
	opened.keyFile,
	"-p",
	String(port),
	"x@127.0.0.1",
	"true",
];

const sshStderr = (args: string[]) =>
	run("ssh", args).then(
		() => "",
		(error: { stderr?: string }) => error.stderr ?? "",
	);

describe.skipIf(!SSHD)("against a real sshd", () => {
	test("learns the host key once, then refuses a changed one and stores nothing new", async () => {
		const { db, identity, env, clock } = setup();
		const port = await freePort();
		const target = { host: "127.0.0.1", port, user: "x" };

		let sshd = await startSshd(port);
		// Hashed on purpose: the host field must not matter to the recording.
		const first = await identity.open(target);
		expect(
			isHostKeyChanged(
				await sshStderr(sshArgs(first, port, ["-o", "HashKnownHosts=yes"])),
			),
		).toBe(false);
		expect(readFileSync(first.knownHostsFile, "utf8")).toContain("ssh-ed25519");
		await first.dispose();
		const stored = listKnownHosts(db);
		expect(stored).toHaveLength(1);

		// Same host and port, other key: ssh refuses it because the seeded file holds the stored one.
		await stop(sshd);
		sshd = await startSshd(port);
		const second = await identity.open(target);
		expect(readFileSync(second.knownHostsFile, "utf8")).toContain(
			"ssh-ed25519",
		);
		const stderr = await sshStderr(sshArgs(second, port));
		expect(isHostKeyChanged(stderr)).toBe(true);
		await second.dispose();
		expect(listKnownHosts(db)).toEqual(stored);

		// The same server key again is accepted without recording anything.
		const third = await identity.open(target);
		await third.dispose();
		expect(listKnownHosts(db)).toEqual(stored);

		// Forgetting the host makes the new key trusted on first use.
		clock.t += 1;
		removeKnownHost(env.db, clock.t, WHO, "127.0.0.1", port);
		const fourth = await identity.open(target);
		expect(isHostKeyChanged(await sshStderr(sshArgs(fourth, port)))).toBe(
			false,
		);
		await fourth.dispose();
		expect(listKnownHosts(db)).toHaveLength(1);
		expect(listKnownHosts(db)[0]?.fingerprint).not.toBe(stored[0]?.fingerprint);
	}, 60_000);
});

import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { LineReader } from "./lines.js";
import {
	type BoxSession,
	cleanBoxKeyLeftovers,
	localTransport,
	sshTransport,
} from "./transport.js";

const fakeAgent = fileURLToPath(
	new URL("./__fixtures__/fake-agent.mjs", import.meta.url),
);
const fakeSsh = fileURLToPath(
	new URL("./__fixtures__/fake-ssh.mjs", import.meta.url),
);

const dirs: string[] = [];
const tmp = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "neo-box-test-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

/** A program that writes without end, whatever its arguments. */
const FLOOD =
	"const chunk = Buffer.alloc(65536); const more = () => { while (process.stdout.write(chunk)); }; process.stdout.on('drain', more); more();\n";
/** Until the session holds back: its buffer is full and it has stopped taking from the process. */
const full = async (session: BoxSession): Promise<void> => {
	while (session.stream.readableLength < session.stream.readableHighWaterMark)
		await new Promise((done) => setTimeout(done, 10));
};

describe("localTransport", () => {
	test("runs the entry as a child process whose stdin and stdout are the stream", async () => {
		const transport = localTransport({
			entry: fakeAgent,
			env: { FAKE_RELEASE: "9.9.9" },
		});
		const session = transport.open();
		const reader = new LineReader(session.stream, 4096);
		const hello = JSON.parse((await reader.readLine()) ?? "null");
		expect(hello).toMatchObject({ v: 1, release: "9.9.9", role: "worker" });
		session.stream.write(`${JSON.stringify({ kind: "control" })}\n`);
		session.stream.end();
		expect(await session.done).toEqual({ code: 0 });
	});

	test("passes only the given environment", async () => {
		const transport = localTransport({
			entry: fakeAgent,
			env: { FAKE_MODE: "refuse" },
		});
		const session = transport.open();
		const text: Buffer[] = [];
		session.stderr.on("data", (c: Buffer) => text.push(c));
		expect(await session.done).toEqual({ code: 255 });
		expect(Buffer.concat(text).toString()).toContain("Permission denied");
	});

	test("kill ends the process, and destroying the stream kills it too", async () => {
		const transport = localTransport({
			entry: fakeAgent,
			env: { FAKE_MODE: "hang" },
		});
		const a = transport.open();
		a.kill();
		expect((await a.done).code).toBeNull();
		const b = transport.open();
		b.stream.destroy();
		expect((await b.done).code).toBeNull();
	});

	// A download nobody takes anything of any more (a cancelled backup, say): its output stands in the pipe, so `done` never
	// came although the process was gone, and whoever waited for it (dispose, neod's shutdown) hung.
	test.each([
		["destroying the stream", (s: BoxSession) => void s.stream.destroy()],
		["kill", (s: BoxSession) => s.kill()],
	])(
		"a session whose output nobody takes is over after %s",
		async (_label, end) => {
			const entry = join(tmp(), "flood.mjs");
			writeFileSync(entry, FLOOD);
			const session = localTransport({ entry, env: {} }).open();
			session.stream.on("error", () => {});
			await full(session);
			end(session);
			expect((await session.done).code).toBeNull();
		},
		10_000,
	);

	test("an entry that does not exist is a session that ended", async () => {
		const transport = localTransport({
			entry: join(tmp(), "nothing.mjs"),
			env: {},
		});
		const session = transport.open();
		session.stream.on("error", () => {});
		expect((await session.done).code).not.toBe(0);
	});
});

describe("sshTransport", () => {
	const options = (base: string) => ({
		address: "192.168.1.20",
		port: 22,
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
		privateKey:
			"-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----",
		tmpDir: base,
		ssh: { command: process.execPath, args: [fakeSsh] },
	});

	test("starts ssh with the fixed options, one forced command and a private key file", async () => {
		const base = tmp();
		const transport = sshTransport(options(base));
		const session = transport.open();
		const reader = new LineReader(session.stream, 65536);
		const seen = JSON.parse((await reader.readLine()) ?? "null") as {
			argv: string[];
			keyMode: number;
			dirMode: number;
			keyBytes: number;
			knownHosts: string;
			env: string[];
		};
		expect(seen.keyMode).toBe(0o600);
		expect(seen.dirMode).toBe(0o700);
		expect(seen.keyBytes).toBeGreaterThan(20);
		expect(seen.knownHosts).toBe(
			"192.168.1.20 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n",
		);
		const a = seen.argv;
		expect(a).toContain("StrictHostKeyChecking=yes");
		expect(a).toContain("BatchMode=yes");
		expect(a).toContain("ForwardAgent=no");
		expect(a).toContain("ClearAllForwardings=yes");
		expect(a).toContain("-T");
		// the user, then `--`, the address, and the one fixed word as the command (the forced command ignores it)
		expect(a.slice(-5)).toEqual([
			"-l",
			"neo",
			"--",
			"192.168.1.20",
			"neo-agent",
		]);
		// no key content on the command line, and no environment but the plain ones
		expect(JSON.stringify(a)).not.toContain("OPENSSH");
		// (the system may add a variable of its own, such as macOS's __CF_USER_TEXT_ENCODING)
		expect(seen.env).toEqual(expect.arrayContaining(["PATH", "LANG"]));
		for (const name of ["HOME", "SSH_AUTH_SOCK", "SSH_ASKPASS", "USER"])
			expect(seen.env).not.toContain(name);
		session.stream.write("hi\n");
		expect(await reader.readLine()).toBe("echo:hi");
		await transport.dispose();
		expect(await session.done).toBeDefined();
	});

	test("dispose kills the sessions, removes the key folder and is safe twice", async () => {
		const base = tmp();
		const transport = sshTransport(options(base));
		expect(
			readdirSync(base).filter((n) => n.startsWith("neo-box-")),
		).toHaveLength(1);
		const session = transport.open();
		await new LineReader(session.stream, 65536).readLine();
		await transport.dispose();
		await transport.dispose();
		expect((await session.done).code).toBeNull();
		expect(readdirSync(base)).toEqual([]);
		expect(() => transport.open()).toThrow(/closed/);
	});

	// what neod's shutdown waits for
	test("dispose ends a session whose output nobody takes", async () => {
		const base = tmp();
		const flood = join(tmp(), "flood.mjs");
		writeFileSync(flood, FLOOD);
		const transport = sshTransport({
			...options(base),
			ssh: { command: process.execPath, args: [flood] },
		});
		const session = transport.open();
		session.stream.on("error", () => {});
		await full(session);
		await transport.dispose();
		expect((await session.done).code).toBeNull();
		expect(readdirSync(base)).toEqual([]);
	}, 10_000);

	test("a port other than 22 goes into the known_hosts line and the options", async () => {
		const base = tmp();
		const transport = sshTransport({ ...options(base), port: 2222 });
		const session = transport.open();
		const seen = JSON.parse(
			(await new LineReader(session.stream, 65536).readLine()) ?? "null",
		) as { argv: string[]; knownHosts: string };
		expect(
			seen.argv.slice(seen.argv.indexOf("-p"), seen.argv.indexOf("-p") + 2),
		).toEqual(["-p", "2222"]);
		expect(seen.knownHosts.startsWith("[192.168.1.20]:2222 ssh-ed25519 ")).toBe(
			true,
		);
		await transport.dispose();
	});

	test("refuses an address, a port, a host key or a key it cannot use, before writing anything", () => {
		const base = tmp();
		const good = options(base);
		for (const bad of [
			{ address: "-oProxyCommand=x" },
			{ address: "host name" },
			{ address: "" },
			{ port: 0 },
			{ port: 70000 },
			{ hostKey: "not a key" },
			{ hostKey: "ssh-ed25519 AAAA" },
			{ privateKey: "  " },
		])
			expect(
				() => sshTransport({ ...good, ...bad }),
				JSON.stringify(bad),
			).toThrow(/cannot use|not usable/);
		expect(readdirSync(base)).toEqual([]);
	});

	test("a second key line hidden behind a newline in the host key does not reach known_hosts", async () => {
		const base = tmp();
		const good = options(base);
		const transport = sshTransport({
			...good,
			hostKey: `${good.hostKey}\nevil.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl`,
		});
		const session = transport.open();
		const seen = JSON.parse(
			(await new LineReader(session.stream, 65536).readLine()) ?? "null",
		) as { knownHosts: string };
		expect(seen.knownHosts).not.toContain("evil.example.com");
		expect(seen.knownHosts.trim().split("\n")).toHaveLength(1);
		await transport.dispose();
	});

	test("cleanBoxKeyLeftovers removes old key folders and nothing else", async () => {
		const base = tmp();
		await mkdir(join(base, "neo-box-old1"), { recursive: true });
		await mkdir(join(base, "neo-box-old2"), { recursive: true });
		await mkdir(join(base, "something-else"), { recursive: true });
		await cleanBoxKeyLeftovers(base);
		expect(readdirSync(base)).toEqual(["something-else"]);
		expect(existsSync(join(base, "something-else"))).toBe(true);
		expect(statSync(base).isDirectory()).toBe(true);
	});
});

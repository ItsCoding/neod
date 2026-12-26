// Throwaway helper for terminal-ws.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the
// installed app's own code: createApp with the real terminal driver (ssh to localhost as the login user into tmux -L neo),
// listening on loopback, and `ws` clients doing what the browser does. The key comes from a test-only SshIdentity built
// like decrypt-ssh-key.mjs does it (only neo may read secret.key and the database); the app's own database is in memory.
//
// Prints `CHECKPOINT <name> <detail>` and waits for a line on stdin there (the test looks at tmux meanwhile), and a last
// line `RESULT <json>` with what it observed.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
// pnpm links packages: resolve from the real directory, where `ws` is a sibling.
const WebSocket = createRequire(
	`${realpathSync(`${app}/node_modules/@fastify/websocket`)}/package.json`,
)("ws");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);
const { createApp } = await import(`${app}/dist/app.js`);
const { readPolicy, writePolicy } = await import(
	`${app}/dist/access/policy.js`
);
const { loginDevice, session: sessionTable } = await import(
	`${app}/dist/db/schema.js`
);
const { createAuth, OWNER_ID } = await import(`${app}/dist/auth/sessions.js`);
const { issueSetupToken } = await import(`${app}/dist/auth/setup-token.js`);
const { runMigrations } = await import(`${app}/dist/db/migrate.js`);
const { openDb } = await import(`${app}/dist/db/open.js`);
const { TerminalRegistry } = await import(`${app}/dist/terminal/registry.js`);

const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");

const vault = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = vault
	.prepare("select name, private_key_enc from ssh_key where is_default = 1")
	.get();
if (!row) throw new Error("no default ssh key");
const privateKey = decrypt(
	loadKeyFile("/var/lib/neo/secret.key"),
	row.private_key_enc,
	row.name,
);

const identityLog = { opened: 0, disposed: 0, dirs: [] };
const identity = {
	async open() {
		const dir = mkdtempSync("/tmp/neo-test-ssh-");
		const keyFile = join(dir, "key");
		const knownHostsFile = join(dir, "known_hosts");
		writeFileSync(keyFile, privateKey, { mode: 0o600 });
		writeFileSync(knownHostsFile, "", { mode: 0o600 });
		identityLog.opened += 1;
		identityLog.dirs.push(dir);
		return {
			keyFile,
			knownHostsFile,
			async dispose() {
				identityLog.disposed += 1;
				rmSync(dir, { recursive: true, force: true });
			},
		};
	},
};

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function checkpoint(name, detail = "") {
	console.log(`CHECKPOINT ${name} ${detail}`.trim());
	await lines.next();
}

async function until(check, ms = 20_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) return false;
		await sleep(100);
	}
}

// The app: real host, in-memory database, loopback.
const PASSWORD = "correct horse battery";
const db = openDb(":memory:");
runMigrations(db);
// The transport rule below fakes a LAN peer (192.168.1.50): in the container's own networks that address is the Internet, where a session
// of the LAN would not count. The policy names its range as the LAN, so the socket reaches the transport rule (4403).
writePolicy(
	db,
	{ ...readPolicy(db), extraLan: ["192.168.1.0/24"] },
	"scenario",
	Date.now(),
);
const auth = createAuth(db, { now: Date.now });
const host = createHost(
	{ NEO_HOST: "real" },
	{ terminal: { loginUser, identity } },
);
const registry = new TerminalRegistry({
	db,
	driver: host.terminal,
	user: loginUser,
	clock: Date.now,
});
let peer = "127.0.0.1";
const fastify = await createApp({
	db,
	auth,
	host,
	clock: Date.now,
	config: {
		origins: ["http://127.0.0.1:8080"],
		features: ["home", "terminal"],
		version: "test",
		cookieSecure: "false",
		loginUser,
	},
	terminal: { registry, peerAddress: () => peer, revalidateMs: 200 },
});
await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
await fastify.listen({ port: 0, host: "127.0.0.1" });
const { port } = fastify.server.address();
// A sign-in needs a known device (the scratch database has no approval to walk): every login is a fresh, already approved browser.
const login = async () => {
	const deviceCookie = auth.devices
		.issue("Scenario browser", "cli", false)
		.cookie.split(";")[0];
	const result = await auth.login({
		password: PASSWORD,
		ip: "127.0.0.1",
		network: "lan",
		cookie: deviceCookie,
		userAgent: "test",
		secure: false,
	});
	const cookie = result.setCookies.find((c) => c.startsWith("neo_session="));
	if (result.answer.kind !== "session" || !cookie || !result.session)
		throw new Error(`login failed: ${JSON.stringify(result.answer)}`);
	return { cookie: cookie.split(";")[0], session: result.session };
};
const main = await login();

const DESKTOP = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop",
	kind: "desktop",
};
const PHONE = {
	id: "22222222-2222-4222-8222-222222222222",
	label: "Phone",
	kind: "phone",
};

function connect(id, device, mode, cookie = main.cookie) {
	const query = `device=${device.id}&label=${encodeURIComponent(device.label)}&kind=${device.kind}&mode=${mode}&cols=100&rows=30`;
	const ws = new WebSocket(
		`ws://127.0.0.1:${port}/ws/terminal/${id}?${query}`,
		{
			headers: { origin: "http://127.0.0.1:8080", cookie },
		},
	);
	const c = { ws, frames: [], chunks: [], closed: undefined };
	c.text = () => Buffer.concat(c.chunks).toString("utf8");
	c.closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
	ws.on("error", () => {});
	ws.on("message", (data, isBinary) => {
		if (isBinary) c.chunks.push(data);
		else c.frames.push(JSON.parse(data.toString()));
	});
	c.frame = (t) => until(() => c.frames.find((f) => f.t === t));
	c.sees = (needle) => until(() => c.text().includes(needle));
	c.type = (text) => ws.send(Buffer.from(text));
	c.json = (frame) => ws.send(JSON.stringify(frame));
	return c;
}
const count = (text, needle) => text.split(needle).length - 1;

const result = {};
const created = await registry.create({
	target: "host",
	cwd: `/home/${loginUser}`,
});
const id = created.id;
result.id = id;

// Controller: hello, typing, output.
let a = connect(id, DESKTOP, "controller");
const hello = await a.frame("hello");
result.hello = hello && {
	role: hello.role,
	gapMs: hello.replay.gapMs,
	sessionId: hello.sessionId,
};
a.type("echo hi-$((20+22))\r");
a.type("printf '\\033[31mred\\033[0m\\n'\r");
result.sawTyped = Boolean(await a.sees("hi-42"));

// A mirror sees it; what it types is dropped, and tmux has it read-only.
const b = connect(id, PHONE, "mirror");
const bHello = await b.frame("hello");
result.mirrorRole = bHello?.role;
b.type("echo from-mirror-$((3+4))\r");
a.type("echo shared-$((2+2))\r");
result.mirrorSaw = Boolean(await b.sees("shared-4"));
await sleep(500);
result.mirrorInputAppears =
	a.text().includes("from-mirror-7") || b.text().includes("from-mirror-7");
await checkpoint("both-attached", id);

// Take over: the phone becomes controller (a new tmux client, now writable), the desktop is told.
b.json({ t: "takeover" });
const bRole = await until(() => b.frames.find((f) => f.t === "role"));
result.takeoverRole = bRole?.role;
const aRole = await a.frame("role");
const aMoved = await a.frame("moved");
result.demotedRole = aRole?.role;
result.movedTo = aMoved?.to?.id === PHONE.id;
b.type("echo by-phone-$((6+6))\r");
result.newControllerTyped = Boolean(await b.sees("by-phone-12"));
result.oldSawNewOutput = Boolean(await a.sees("by-phone-12"));
a.type("echo by-desktop-$((7+7))\r");
await sleep(500);
result.oldInputAppears =
	a.text().includes("by-desktop-14") || b.text().includes("by-desktop-14");
await checkpoint("after-takeover", id);

// The desktop's tab dies: the session lives, nobody is attached.
a.ws.terminate();
await a.closed;
b.ws.close();
await b.closed;
await until(
	() =>
		registry.get(id)?.controller === null &&
		registry.get(id)?.mirrors.length === 0,
);
await checkpoint("dropped", id);

// Reconnect: a new hello with a gap, the screen is repainted once (no old output twice).
a = connect(id, DESKTOP, "controller");
const hello2 = await a.frame("hello");
result.reconnectHello = hello2 && {
	role: hello2.role,
	gapMs: typeof hello2.replay.gapMs,
};
result.reconnectSaw = Boolean(await a.sees("hi-42"));
await sleep(500);
result.reconnectCount = count(a.text(), "hi-42");
a.type("echo again-$((1+1))\r");
result.reconnectTyped = Boolean(await a.sees("again-2"));

// History over tRPC: the capture keeps its colours.
const history = await fastify.inject({
	method: "GET",
	url: `/trpc/terminal.history?input=${encodeURIComponent(JSON.stringify({ id, lines: 200 }))}`,
	headers: { cookie: main.cookie },
});
const text = history.json().result?.data?.text ?? "";
result.historyAnsi = text.includes("\u001b[31mred") && text.includes("hi-42");

// The transport rule with the real driver.
peer = "192.168.1.50";
const lan = connect(id, PHONE, "mirror");
result.lanClose = await lan.closed;
peer = "100.101.102.103";
// A session counts on the network it was made on, and off the LAN a sign-in asks for 2FA: the owner's session on Tailscale is a row.
// A real sign-in from a Tailscale peer is not done in this scratch harness (it would need TOTP enabled here and the peer
// classified by the real access service; the sign-in flow itself is covered by e2e and the unit tests), so the two rows stand in
// for what startSession writes (a device and a session on that network). If startSession gains a column or a binding, this
// scenario fails or diverges: update it with it.
const onTailscale = (() => {
	const now = Date.now();
	const token = randomBytes(32).toString("hex");
	const deviceId = randomUUID();
	db.insert(loginDevice)
		.values({
			id: deviceId,
			tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
			name: "Scenario Tailscale browser",
			createdAt: now,
			approvedAt: now,
			approvedVia: "cli",
		})
		.run();
	db.insert(sessionTable)
		.values({
			id: randomUUID(),
			tokenHash: createHash("sha256").update(token).digest("hex"),
			ownerId: OWNER_ID,
			createdAt: now,
			lastSeenAt: now,
			expiresAt: now + 3_600_000,
			network: "tailscale",
			deviceId,
		})
		.run();
	return `neo_session=${token}`;
})();
const tail = connect(id, PHONE, "mirror", onTailscale);
result.tailscaleHello = Boolean(await tail.frame("hello"));
tail.ws.close();
await tail.closed;
peer = "127.0.0.1";

// A revoked session closes the socket and frees the controller.
const second = await login();
const c = connect(id, PHONE, "mirror", second.cookie);
await c.frame("hello");
auth.revoke(second.session.id);
result.revokedClose = await c.closed;

// Killing the session closes the sockets with 4410, and the session leaves the list: the owner ended it.
await registry.kill(id);
result.killedClose = await a.closed;
result.listedAfterKill = registry.get(id) !== undefined;
result.goneBy = registry.goneBy(id);
await checkpoint("killed", id);

await fastify.close();
// A reconcile may have an ssh call in flight at this moment; every identity opened must be disposed once it ends.
await until(() => identityLog.disposed === identityLog.opened, 20_000);
result.identity = {
	opened: identityLog.opened,
	disposed: identityLog.disposed,
	dirsRemoved: identityLog.dirs.every((dir) => !existsSync(dir)),
};
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);

// Throwaway helper for vm-terminal.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the
// installed app's own code: createApp with the real terminal driver and the real key vault (the default key of the
// installed neo is copied into a scratch database), listening on loopback. The "virtual machine" is the second dev-target
// container: it has sshd, tmux and a user with a password, and the app is told it is a running machine called dev-box at
// that container's address. Everything else (enrolment over ssh with a pty, host key pinning, tmux on the other side,
// websocket clients) is the real code.
//
// Arguments: <vm address> <vm hostname> <vm user> <vm password>.
// Prints `CHECKPOINT <name> <detail>` and waits for a line on stdin there (the test looks at the machine meanwhile), and
// a last line `RESULT <json>` with what it observed.
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const [VM_IP, VM_HOSTNAME, VM_USER, VM_PASSWORD] = process.argv.slice(2);
const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const WebSocket = createRequire(
	`${realpathSync(`${app}/node_modules/@fastify/websocket`)}/package.json`,
)("ws");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);
const { createApp } = await import(`${app}/dist/app.js`);
const { createAuth } = await import(`${app}/dist/auth/sessions.js`);
const { issueSetupToken } = await import(`${app}/dist/auth/setup-token.js`);
const { runMigrations } = await import(`${app}/dist/db/migrate.js`);
const { openDb } = await import(`${app}/dist/db/open.js`);
const { createSshIdentity } = await import(`${app}/dist/vault/identity.js`);
const { updateTerminalAccess } = await import(`${app}/dist/vault/enrol.js`);

const ORIGIN = "http://127.0.0.1:8080";
const PASSWORD = "correct horse battery";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");
const dataKey = loadKeyFile("/var/lib/neo/secret.key");

const dir = mkdtempSync(join(tmpdir(), "neo-vm-terminal-"));
const DBFILE = join(dir, "neo.db");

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

// The default key of the installed neo goes into the scratch vault: the vault code is the real one.
const real = new Database("/var/lib/neo/neo.db", { readonly: true });
const keyRow = real.prepare("select * from ssh_key where is_default = 1").get();
real.close();
if (!keyRow) throw new Error("no default ssh key");

const machine = {
	id: UUID,
	name: "dev-box",
	box: "local",
	state: "running",
	ip: VM_IP,
};
const machines = {
	loaded: true,
	list: () => [machine],
	start: async () => {},
	stop: async () => {},
	events: new EventEmitter(),
};
const vmMetrics = { start() {}, stop() {} };

let first = true;
async function boot() {
	const db = openDb(DBFILE);
	runMigrations(db);
	if (first) {
		const cols = Object.keys(keyRow);
		db.$client
			.prepare(
				`insert into ssh_key (${cols.join(",")}) values (${cols.map(() => "?").join(",")})`,
			)
			.run(...cols.map((c) => keyRow[c]));
	}
	const auth = createAuth(db, { now: Date.now });
	const identity = createSshIdentity({ db, dataKey, now: Date.now });
	const host = createHost(
		{ NEO_HOST: "real" },
		{ terminal: { loginUser, identity } },
	);
	const fastify = await createApp({
		db,
		auth,
		host,
		clock: Date.now,
		dataKey,
		config: {
			origins: [ORIGIN],
			features: ["home", "machines", "terminal", "terminal.vms"],
			version: "test",
			cookieSecure: "false",
			loginUser,
		},
		services: { machines, vmMetrics },
		terminal: { peerAddress: () => "127.0.0.1", revalidateMs: 200 },
	});
	if (first) {
		await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
		first = false;
	}
	await fastify.listen({ port: 0, host: "127.0.0.1" });
	const { port } = fastify.server.address();
	const s = { db, fastify, port, host, cookie: "", csrf: "" };
	// A sign-in needs a known device (the scratch database has no approval to walk): this browser is already approved.
	const deviceCookie = auth.devices
		.issue("Scenario browser", "cli", false)
		.cookie.split(";")[0];
	const login = await fastify.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			"content-type": "application/json",
			origin: ORIGIN,
			cookie: deviceCookie,
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	s.cookie = /neo_session=[^;]+/.exec(String(login.headers["set-cookie"]))?.[0];
	s.csrf = login.json().result?.data?.csrfToken;
	if (!s.cookie || !s.csrf) throw new Error(`login failed: ${login.body}`);
	return s;
}
async function shutdown(s) {
	await s.fastify.close();
	s.db.$client.close();
}

/** One tRPC call as the signed-in owner: `{ data }` or `{ error: { code, message } }`. */
async function call(s, path, input, query = false) {
	const res = query
		? await s.fastify.inject({
				method: "GET",
				url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
				headers: { cookie: s.cookie },
			})
		: await s.fastify.inject({
				method: "POST",
				url: `/trpc/${path}`,
				headers: {
					"content-type": "application/json",
					origin: ORIGIN,
					cookie: s.cookie,
					"x-neo-csrf": s.csrf,
				},
				payload: JSON.stringify(input ?? {}),
			});
	const body = res.json();
	if (body.error)
		return {
			error: { code: body.error.data?.neoCode, message: body.error.message },
		};
	return { data: body.result.data };
}

const DESKTOP = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop",
	kind: "desktop",
};
function connect(s, id) {
	const query = `device=${DESKTOP.id}&label=Desktop&kind=desktop&mode=controller&cols=100&rows=30`;
	const ws = new WebSocket(
		`ws://127.0.0.1:${s.port}/ws/terminal/${id}?${query}`,
		{
			headers: { origin: ORIGIN, cookie: s.cookie },
		},
	);
	const c = { ws, frames: [], chunks: [] };
	c.text = () => Buffer.concat(c.chunks).toString("utf8");
	c.closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
	ws.on("error", () => {});
	ws.on("message", (data, isBinary) => {
		if (isBinary) c.chunks.push(data);
		else c.frames.push(JSON.parse(data.toString()));
	});
	c.frame = (t, ms) => until(() => c.frames.find((f) => f.t === t), ms);
	c.sees = (needle, ms) => until(() => c.text().includes(needle), ms);
	c.type = (text) => ws.send(Buffer.from(text));
	return c;
}

const result = {};
let s = await boot();

// 1. Before: the machine is not a target, there is no access.
result.targetsBefore = (
	await call(s, "terminal.targets.list", undefined, true)
).data?.map((t) => t.id);
result.statusBefore = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
/** Whether the files of the machine can be opened, and how long it took to say so. */
async function filesState() {
	const started = Date.now();
	const answer = await call(s, "files.machine", { name: "dev-box" }, true);
	return { ...(answer.data ?? answer.error), ms: Date.now() - started };
}
result.filesWithoutAccess = await filesState();

// 2. A wrong password changes nothing.
const wrong = await call(s, "machines.terminal.enroll", {
	name: "dev-box",
	user: VM_USER,
	password: "not-the-password",
});
result.wrong = wrong.error;
result.statusAfterWrong = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
await checkpoint("wrong-password");

// 3. The right one.
const enrolled = await call(s, "machines.terminal.enroll", {
	name: "dev-box",
	user: VM_USER,
	password: VM_PASSWORD,
});
result.enrolled = enrolled.data ?? enrolled.error;
result.knownHosts = s.db.$client
	.prepare("select host, port, key_type from known_host order by host")
	.all();
result.audit = s.db.$client
	.prepare("select action from audit where action like 'machine.terminal%'")
	.all()
	.map((r) => r.action);
// The password is nowhere in neo's database.
const tables = s.db.$client
	.prepare("select name from sqlite_master where type = 'table'")
	.all()
	.map((r) => r.name);
result.passwordInDatabase = tables.some((t) =>
	JSON.stringify(s.db.$client.prepare(`select * from "${t}"`).all()).includes(
		VM_PASSWORD,
	),
);
result.targetsAfter = (
	await call(s, "terminal.targets.list", undefined, true)
).data?.map((t) => `${t.id}:${t.state ?? ""}`);
await checkpoint("enrolled");

// 3b. tmux (2c.7). The test removes the package from the machine here. A session command that finds no tmux is
// remembered, also by the next app (a restart of neo); the install types the sudo password once; a wrong one is
// refused; afterwards tmux is there and the flag says so.
await checkpoint("remove-tmux");
result.noTmuxCreate = (
	await call(s, "terminal.sessions.create", { target: "dev-box" })
).error;
result.statusAfterMissing = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
await shutdown(s);
s = await boot();
result.statusAfterRestart = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
result.installWrong = (
	await call(s, "machines.terminal.installTmux", {
		name: "dev-box",
		password: "not-the-sudo-password",
	})
).error;
result.statusAfterWrongSudo = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
const installed = await call(s, "machines.terminal.installTmux", {
	name: "dev-box",
	password: VM_PASSWORD,
});
result.installed = installed.data ?? installed.error;
result.installAudit = s.db.$client
	.prepare(
		"select action from audit where action like 'machine.terminal.install-tmux%'",
	)
	.all()
	.map((r) => r.action);
result.passwordInDatabaseAfterInstall = tables.some((t) =>
	JSON.stringify(s.db.$client.prepare(`select * from "${t}"`).all()).includes(
		VM_PASSWORD,
	),
);
await checkpoint("tmux-installed");

// 3c. Open in VS Code reaches the server of a machine through `ssh -L <local unix socket>:<its unix socket>`. The test
// puts a small listener on the machine's socket and sets the machine's key line back to what older releases wrote
// (`restrict,pty`: no forwarding). The forward is then refused; neo's own upgrade (the one a start of VS Code runs before
// its first tunnel) makes the line current over the connection that still works, and the forward answers.
const REMOTE_SOCKET = `/home/${VM_USER}/.local/share/neo/code-server-run/s`;
const socketDir = join(dir, "sockets");
mkdirSync(socketDir, { mode: 0o700 });
function get(socketPath) {
	return new Promise((resolve) => {
		const req = request(
			{ socketPath, path: "/healthz", timeout: 5000 },
			(res) => {
				let body = "";
				res.on("data", (c) => {
					body += c;
				});
				res.on("end", () => resolve({ status: res.statusCode, body }));
			},
		);
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve({ status: 0, body: "" }));
		req.end();
	});
}
async function forward(name) {
	const localSocket = join(socketDir, `${name}.sock`);
	const tunnel = await s.host.terminal.openTunnel({
		target: "dev-box",
		localSocket,
		remoteSocket: REMOTE_SOCKET,
	});
	await until(() => existsSync(localSocket), 10_000);
	const answer = await get(localSocket);
	tunnel.close();
	return answer;
}
await checkpoint("old-key-line");
result.forwardOldLine = await forward("old");
result.accessUpgrade = await updateTerminalAccess(
	s.host.terminal,
	"dev-box",
	keyRow.public_key,
);
await checkpoint("key-line-upgraded");
result.forwardNewLine = await forward("new");
result.accessUpgradeAgain = await updateTerminalAccess(
	s.host.terminal,
	"dev-box",
	keyRow.public_key,
);

// 4. A session in the machine: it runs there, as that account.
const created = await call(s, "terminal.sessions.create", {
	target: "dev-box",
});
result.created = created.data
	? {
			target: created.data.target,
			user: created.data.user,
			state: created.data.state,
		}
	: created.error;
const id = created.data?.id;
let a = connect(s, id);
result.hello = Boolean(await a.frame("hello"));
a.type("echo host-$(hostname)-$((20+22))\r");
a.type("echo account-$(id -un)\r");
result.ranInMachine = Boolean(await a.sees(`host-${VM_HOSTNAME}-42`));
result.ranAsAccount = Boolean(await a.sees(`account-${VM_USER}`));
await checkpoint("session", id);

// 5. neo restarts (a new app on the same database): the session is still there, nothing asks for a password.
a.ws.close();
await a.closed;
await shutdown(s);
s = await boot();
result.afterRestartListed = Boolean(
	await until(async () => {
		const list = (await call(s, "terminal.sessions.list", undefined, true))
			.data;
		return list?.find((x) => x.id === id && x.state === "running");
	}),
);
a = connect(s, id);
result.restartHello = Boolean(await a.frame("hello"));
result.restartRepaint = Boolean(await a.sees(`host-${VM_HOSTNAME}-42`));
a.type("echo again-$((1+1))\r");
result.restartTyped = Boolean(await a.sees("again-2"));
result.history = (
	await call(s, "terminal.history", { id, lines: 200 }, true)
).data?.text?.includes(`account-${VM_USER}`);
// 5b. A file pasted into the session lands in the machine.
const pasted = Buffer.from("pasted into the machine\n");
const paste = await s.fastify.inject({
	method: "POST",
	url: `/api/terminal/${id}/paste?device=${DESKTOP.id}&name=note.txt`,
	headers: {
		origin: ORIGIN,
		cookie: s.cookie,
		"x-neo-csrf": s.csrf,
		"content-type": "application/octet-stream",
		"content-length": String(pasted.length),
	},
	payload: pasted,
});
result.paste = { status: paste.statusCode, ...paste.json() };
await checkpoint("pasted", result.paste.path ?? "");
a.ws.close();
await a.closed;

// 5b2. The machine's files, by its UUID and with no terminal session: it has no Node.js of its own until the test copies
// the release's in.
const HOME = `/home/${VM_USER}`;
const byUuid = { machine: UUID };
const answered = (r) => r.data ?? r.error;
await checkpoint("files-start");
result.filesWithoutNode = await filesState();
await checkpoint("files-node");
result.filesReady = await filesState();
result.filesList = (
	await call(s, "files.list", { path: HOME, ...byUuid }, true)
).data?.entries.map((e) => e.name);
const note = `${HOME}/from-neod.txt`;
result.filesCreate = answered(
	await call(s, "files.create", { path: note, kind: "file", ...byUuid }),
);
const opened = await call(s, "files.read", { path: note, ...byUuid }, true);
result.filesSave = answered(
	await call(s, "files.save", {
		path: note,
		content: "written by neod\n",
		token: opened.data?.token ?? "",
		...byUuid,
	}),
)?.status;
const big = randomBytes(50 * 1024 * 1024);
const upload = await s.fastify.inject({
	method: "PUT",
	url: `/api/files/upload?dir=${encodeURIComponent(HOME)}&name=big.bin&machine=${UUID}`,
	headers: {
		origin: ORIGIN,
		cookie: s.cookie,
		"x-neo-csrf": s.csrf,
		"content-type": "application/octet-stream",
		"content-length": String(big.length),
	},
	payload: big,
});
result.filesUpload = { status: upload.statusCode, ...upload.json() };
result.filesSum = createHash("sha256").update(big).digest("hex");
await checkpoint("files-uploaded");
result.filesRootOnly = answered(
	await call(
		s,
		"files.read",
		{ path: "/etc/files-root-only.txt", ...byUuid },
		true,
	),
);
for (const path of [note, `${HOME}/big.bin`])
	await call(s, "files.remove", { path, ...byUuid });
result.filesAudit = s.db.$client
	.prepare("select action from audit where action like 'files.%' order by id")
	.all()
	.map((r) => r.action);
await checkpoint("files-done");

// 5c. The machine is one of the other box, and that box is away: what neod has of it is the last list, and the machine does
// not answer (an address nobody has). neod restarts meanwhile. The session row and the enrolment stay, and the list says which
// box is away; when the box is back it is the same tmux session.
Object.assign(machine, {
	box: "box-0000b0b2",
	offline: true,
	ip: "192.0.2.1",
});
await shutdown(s);
s = await boot();
const devBox = async () =>
	(await call(s, "terminal.targets.list", undefined, true)).data?.find(
		(t) => t.id === "dev-box",
	);
result.awayTarget = await until(async () => {
	const t = await devBox();
	return t?.state === "unreachable" ? { state: t.state, away: t.away } : false;
}, 60_000);
const sessionState = async () =>
	(await call(s, "terminal.sessions.list", undefined, true)).data?.find(
		(x) => x.id === id,
	)?.state;
result.awaySession = await sessionState();
result.awayStatus = (
	await call(s, "machines.terminal.status", { name: "dev-box" }, true)
).data;
Object.assign(machine, { offline: false, ip: VM_IP });
result.backTarget = Boolean(
	await until(async () => (await devBox())?.state === "available", 60_000),
);
a = connect(s, id);
result.backHello = Boolean(await a.frame("hello"));
result.backRepaint = Boolean(await a.sees(`host-${VM_HOSTNAME}-42`));
a.type("echo back-$((2+3))\r");
result.backTyped = Boolean(await a.sees("back-5"));
result.backSession = await sessionState();
a.ws.close();
await a.closed;
await checkpoint("restarted", id);

// 6. The machine's host key changed: nothing is trusted silently, the sessions are kept.
const refused = await call(s, "terminal.sessions.create", {
	target: "dev-box",
});
result.hostKeyChanged = refused.error ?? { unexpected: refused.data };
const b = connect(s, id);
result.attachAfterChange = {
	hello: Boolean(await b.frame("hello", 8000)),
	closeCode: await Promise.race([b.closed, sleep(10_000).then(() => "open")]),
};
b.ws.terminate();
result.unreachable = Boolean(
	await until(async () => {
		const list = (await call(s, "terminal.targets.list", undefined, true)).data;
		return list?.find((t) => t.id === "dev-box")?.state === "unreachable";
	}, 40_000),
);
result.sessionKept = (
	await call(s, "terminal.sessions.list", undefined, true)
).data?.find((x) => x.id === id)?.state;
result.knownHostsAfterChange = s.db.$client
	.prepare("select count(*) as n from known_host where host like 'neo-vm-%'")
	.get().n;
// The files follow the same pinned key: another one is told as such, and nothing is sent.
result.filesChangedKey = await filesState();
result.filesAfterChange = (
	await call(s, "files.create", {
		path: `/home/${VM_USER}/must-not-exist`,
		kind: "file",
		machine: UUID,
	})
).error;
await checkpoint("hostkey-changed", id);
await checkpoint("sshd-stop");
result.filesStopped = await filesState();
await checkpoint("sshd-start");

// 7. Removing the access forgets the machine's host key and drops its sessions from the list.
const removed = await call(s, "machines.terminal.remove", { name: "dev-box" });
result.removed = removed.data ?? removed.error;
result.filesRemoved = (
	await call(s, "files.list", { path: `/home/${VM_USER}`, machine: UUID }, true)
).error;
result.afterRemove = {
	knownHosts: s.db.$client
		.prepare("select count(*) as n from known_host where host like 'neo-vm-%'")
		.get().n,
	session: (
		await call(s, "terminal.sessions.list", undefined, true)
	).data?.find((x) => x.id === id)?.state,
	targets: (await call(s, "terminal.targets.list", undefined, true)).data?.map(
		(t) => t.id,
	),
	audit: s.db.$client
		.prepare("select action from audit where action like 'machine.terminal%'")
		.all()
		.map((r) => r.action),
};
await shutdown(s);
rmSync(dir, { recursive: true, force: true });
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);

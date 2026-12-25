// Throwaway helper for terminal-driver.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the
// installed app's own code: the real terminal driver from @neo/host over ssh to localhost as the login user. The key comes
// from a test-only SshIdentity built like decrypt-ssh-key.mjs does it (only neo may read secret.key and the database).
//
//   node terminal-driver-scenario.mjs one <cwd with hostile characters>   create, type, detach, reattach, mirror, capture
//   node terminal-driver-scenario.mjs two                                  after `systemctl restart neo`: the session is still there
//   node terminal-driver-scenario.mjs copy <id> <all|some>                 mouse selections in the session and what they copy
//
// Prints `CHECKPOINT <name>` and waits for a line on stdin there (the test inspects tmux meanwhile), and a last line
// `RESULT <json>` with what it observed.
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);

const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");

const db = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = db
	.prepare("select name, private_key_enc from ssh_key where is_default = 1")
	.get();
if (!row) throw new Error("no default ssh key");
const privateKey = decrypt(
	loadKeyFile("/var/lib/neo/secret.key"),
	row.private_key_enc,
	row.name,
);

const identityLog = { opened: 0, disposed: 0, dirs: [], knownHosts: "" };
const identity = {
	async open(target) {
		if (
			target.host !== "localhost" ||
			target.port !== 22 ||
			target.user !== loginUser
		) {
			throw new Error(`unexpected target ${JSON.stringify(target)}`);
		}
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
				const known = readFileSync(knownHostsFile, "utf8");
				if (known) identityLog.knownHosts = known;
				rmSync(dir, { recursive: true, force: true });
			},
		};
	},
};

const { terminal } = createHost(
	{ NEO_HOST: "real" },
	{ terminal: { loginUser, identity } },
);

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function checkpoint(name, detail = "") {
	console.log(`CHECKPOINT ${name} ${detail}`.trim());
	await lines.next();
}

function watch(attachment) {
	const chunks = [];
	const exits = [];
	attachment.onData((chunk) => chunks.push(Buffer.from(chunk)));
	attachment.onExit((code) => exits.push(code));
	return { text: () => Buffer.concat(chunks).toString("utf8"), exits };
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

const sees = (watcher, needle) => until(() => watcher.text().includes(needle));
const clients = async (id) =>
	(await terminal.list()).find((s) => s.id === id)?.attachedClients;
const newId = () =>
	Array.from(
		{ length: 10 },
		() =>
			"abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)],
	).join("");

const mode = process.argv[2];
const result = {};

if (mode === "one") {
	const hostileCwd = process.argv[3];
	const id = newId();
	const hostileId = newId();
	result.id = id;

	// A session from outside neo (the test created it as the login user) is listed without an id and can be adopted.
	const foreign = (await terminal.list()).find((s) => s.name === "my work");
	result.foreign = foreign ? { id: foreign.id, cwd: foreign.cwd } : null;
	if (foreign) {
		const adoptedId = newId();
		await terminal.adopt(foreign.name, adoptedId);
		result.adopted = (await terminal.list()).some(
			(s) => s.id === adoptedId && s.name === `neo-${adoptedId}`,
		);
		await terminal.kill(adoptedId);
	}

	// Create, type, see the output.
	await terminal.ensure({ id, target: "host", cwd: `/home/${loginUser}` });
	await terminal.ensure({ id, target: "host", cwd: "/", command: "sleep 1" });
	const listed = (await terminal.list()).filter((s) => s.id === id);
	result.listed = listed.map((s) => ({ cwd: s.cwd, name: s.name, id: s.id }));
	// the home folder is in no repository: the look went through and says so
	result.homeRepo = listed[0]?.repo;
	const first = await terminal.attach(id, {
		mode: "control",
		cols: 100,
		rows: 30,
	});
	const firstOut = watch(first);
	first.write("echo hi-$((20+22))\r");
	first.write("printf 'caf\\303\\251 \\342\\202\\254\\n'\r");
	first.write("printf '\\033[31mred\\033[0m\\n'\r");
	result.sawFirst = await sees(firstOut, "hi-42");
	result.sawUnicode = await sees(firstOut, "café €");

	// Detach: the session keeps running.
	first.close();
	result.detachedClients = await until(
		async () => (await clients(id)) === 0 && "zero",
	);
	result.survivedDetach = (await terminal.list()).some((s) => s.id === id);

	// Reattach: the screen comes back, and typing still works.
	const again = await terminal.attach(id, {
		mode: "control",
		cols: 100,
		rows: 30,
	});
	const againOut = watch(again);
	result.sawAfterReattach = await sees(againOut, "hi-42");
	again.write("echo second-$((1+1))\r");
	result.sawSecond = await sees(againOut, "second-2");

	// A mirror sees the same, and what it writes goes nowhere.
	const mirror = await terminal.attach(id, {
		mode: "mirror",
		cols: 60,
		rows: 20,
	});
	const mirrorOut = watch(mirror);
	mirror.write("echo from-mirror-$((3+4))\r");
	mirror.resize(30, 10);
	again.write("echo third-$((2+2))\r");
	result.mirrorSawControl = await sees(mirrorOut, "third-4");
	await sleep(500);
	result.mirrorTypedAppears =
		againOut.text().includes("from-mirror-7") ||
		mirrorOut.text().includes("from-mirror-7");
	result.clientsWhileBoth = await clients(id);
	await checkpoint("both-attached", id);

	// Capture keeps the history and the colours.
	const captured = await terminal.capture(id, 200);
	result.captureHasOutput =
		captured.includes("hi-42") && captured.includes("third-4");
	result.captureHasAnsi = captured.includes("\u001b[31mred");
	result.captureTrailing =
		captured.endsWith("\n") && !captured.endsWith("\n\n");

	// Hostile values reach the host as written: a directory with quotes, a space and $(...) in its name; a command with quotes.
	await terminal.ensure({
		id: hostileId,
		target: "host",
		cwd: hostileCwd,
		command: `printf '%s|%s\\n' 'a b' "it's"; sleep 120`,
	});
	const hostile = (await terminal.list()).find((s) => s.id === hostileId);
	result.hostileCwd = hostile?.cwd === hostileCwd;
	// the test made this folder a repository: found under the same hostile name
	result.hostileRepo = hostile?.repo;
	const hostileOut = await until(async () => {
		const text = await terminal.capture(hostileId, 50);
		return text.includes("a b|it's") && text;
	});
	result.hostileCommand = Boolean(hostileOut);
	await terminal.kill(hostileId);
	result.hostileGone = !(await terminal.list()).some((s) => s.id === hostileId);

	// Killing a session that is already gone is fine; capturing one is not.
	await terminal.kill(hostileId);
	result.captureGone = await terminal.capture(hostileId, 5).then(
		() => "returned",
		(e) => String(e.message),
	);

	again.close();
	mirror.close();
	await until(async () => (await clients(id)) === 0);

	// A listing that is held up: tmux stands still, as on a stalled computer. Neither the listing nor the question about the
	// one session gets an answer, and the session is there afterwards.
	const word = (promise) =>
		promise.then(
			(value) => value,
			() => "failed",
		);
	await checkpoint("stall");
	[result.stalledList, result.stalledHas] = await Promise.all([
		word(terminal.list().then(() => "answered")),
		word(terminal.has(id)),
	]);
	await checkpoint("resume");
	result.afterStall = {
		listed: (await terminal.list()).some((s) => s.id === id),
		has: await terminal.has(id),
		never: await terminal.has(newId()),
	};
	// A socket that may not be opened is a connect error too, and says nothing about the sessions.
	await checkpoint("deny");
	result.deniedList = await word(terminal.list().then(() => "answered"));
	result.deniedHas = await word(terminal.has(id));
	await checkpoint("allow");

	// The session stays for phase two.
} else if (mode === "copy") {
	// A session that runs the case screen is there already (the test made it). Mouse reports go in through the attachment,
	// the OSC 52 that comes out of it is what neo would put on the clipboard.
	const [, , , id, which] = process.argv;
	const cases = await import("./terminal-copy-cases.mjs");
	const attachment = await terminal.attach(id, {
		mode: "control",
		cols: cases.COLS,
		rows: cases.ROWS,
	});
	const out = watch(attachment);
	await checkpoint("attached");
	result.shown = await sees(out, "last line");
	const copies = () =>
		Array.from(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 52
			out.text().matchAll(/\x1b\]52;[^;]*;([A-Za-z0-9+/=]*)\x07/g),
			(match) => Buffer.from(match[1], "base64").toString("utf8"),
		);
	const drive = cases.copyDriver({
		write: (data) => attachment.write(data),
		copies,
		sleep,
		held: (name) => checkpoint("held", encodeURIComponent(name)),
		mode: (name) => checkpoint("mode", encodeURIComponent(name)),
	});
	if (which === "all") {
		result.normal = await drive.cases();
		result.scrolled = await drive.cases(cases.SCROLLED, true);
		result.keyboard = await drive.keyboard();
		result.loads = await drive.loads();
		await checkpoint("leaving");
		result.left = await drive.left();
	} else result.normal = await drive.cases(cases.SCROLLED);
	attachment.close();
} else if (mode === "two") {
	const id = process.argv[3];
	result.listed = (await terminal.list()).some((s) => s.id === id);
	const attachment = await terminal.attach(id, {
		mode: "control",
		cols: 100,
		rows: 30,
	});
	const out = watch(attachment);
	result.sawOldOutput = await sees(out, "hi-42");
	attachment.write("echo after-restart-$((5+5))\r");
	result.sawNewOutput = await sees(out, "after-restart-10");
	attachment.close();
	await terminal.kill(id);
	result.killed = !(await terminal.list()).some((s) => s.id === id);
	// tmux's own word about it: the server may have left with its last session
	result.hasAfterKill = await terminal.has(id);
	result.listAfterKill = (await terminal.list()).filter(
		(s) => s.id !== null,
	).length;
} else {
	throw new Error(`unknown mode ${mode}`);
}

result.identity = {
	opened: identityLog.opened,
	disposed: identityLog.disposed,
	dirsRemoved: identityLog.dirs.every((dir) => !existsSync(dir)),
	knownHostsRecorded:
		/^(localhost|\[localhost\])/.test(identityLog.knownHosts) ||
		identityLog.knownHosts.includes("localhost"),
};
console.log(`RESULT ${JSON.stringify(result)}`);
process.exit(0);

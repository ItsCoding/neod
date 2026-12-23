// A stand-in for OpenSSH's sign-in, for tests (plan 2026-12-23, section 5). Run as `node fake-ssh-askpass.mjs <scenario> <ssh args>`.
// It behaves as OpenSSH 10.0 does where neod depends on it:
// - it reads the hop blocks of the `-F` config and checks the pinned host key first (a mismatch never starts the askpass);
// - `readpass.c`: the askpass is its own child, started as `<askpass> <prompt>` with a pipe for its output; at most 1023 bytes are
//   read and cut at the first `\r` or `\n`; an askpass that failed gives an empty answer, which is sent;
// - `sshconnect2.c`: the password method asks `user@host's password: ` (host in lower case), keyboard-interactive asks
//   `(user@host) <text>` and sends a request's answers only when all its prompts are answered;
// - `sshconnect.c`: a `ProxyCommand` is a child, `$SHELL -c 'exec <line>'` with `%h` and `%p` filled in, on the same standard
//   error; `log.c`: with `-E` what ssh says goes into that file instead. The `ssh` of the line is the one on the PATH;
// - `ssh.c` `ssh_session2`: once the login was taken, and only then, `LocalCommand` runs as `$SHELL -c <line>`;
// - `ConnectTimeout` also limits the wait for the far side through a `ProxyCommand` (a second lasts `scenario.second` ms);
// - `clientloop.c`: an ssh that is ended after its login catches the signal and exits 255.
// Everything it did goes to the scenario's log, one JSON line each: `send` is what a server would have received.
import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";

const [scenarioFile, ...argv] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));

const record = (event) =>
	appendFileSync(
		scenario.log,
		`${JSON.stringify({ pid: process.pid, ...event })}\n`,
	);
const out = (text) => writeSync(1, text);
const logFile = argv.includes("-E") ? argv[argv.indexOf("-E") + 1] : undefined;
const err = (text) =>
	logFile ? appendFileSync(logFile, text) : writeSync(2, text);
const die = (code, message) => {
	if (message) err(`${message}\r\n`);
	process.exit(code);
};

const option = (name) => {
	const at = argv.indexOf(name);
	return at === -1 ? undefined : argv[at + 1];
};
const configFile = option("-F");
const forward = option("-W");
const separator = argv.indexOf("--");
// the jump's command line has no `--`: its alias is the last word
const alias = separator === -1 ? argv.at(-1) : argv[separator + 1];
const command = separator === -1 ? undefined : argv[separator + 2];
const hopName = alias === "neo-dest" ? "dest" : "jump";

const blocks = {};
let block;
for (const line of readFileSync(configFile, "utf8").split("\n")) {
	const [word, ...rest] = line.trim().split(/\s+/);
	if (!word) continue;
	if (word === "Host") {
		block = {};
		blocks[rest[0]] = block;
	} else block[word] = rest.join(" ");
}
const conf = blocks[alias];

const folder = dirname(configFile);
/** Every file of the private folder, with its mode. */
function snapshot() {
	const files = {};
	for (const name of readdirSync(folder)) {
		const path = join(folder, name);
		const stats = statSync(path);
		files[name] = {
			mode: stats.mode & 0o777,
			content: stats.isFile() ? readFileSync(path, "utf8") : "<socket>",
		};
	}
	return { dirMode: statSync(folder).mode & 0o777, files };
}

record({
	event: "start",
	hop: hopName,
	ppid: process.ppid,
	argv,
	env: process.env,
	...snapshot(),
});

process.on("SIGUSR2", () =>
	die(255, "Connection to the server closed by remote host."),
);
const forever = () => setInterval(() => {}, 1000);
// silent for good, but not beyond the process that started it: a stopped test leaves nothing running
const silent = () => {
	const parent = process.ppid;
	setInterval(() => {
		if (process.ppid !== parent) process.exit(255);
	}, 200);
};

const host = conf.HostName;
const port = Number(conf.Port);
const user = conf.User;
const hostLower = host.toLowerCase();
const server = scenario.servers[`${host}:${port}`];

// ---- the jump --------------------------------------------------------------------------------------------------------------------

/** Waits for the proxy's tunnel; one that ends first ends this ssh too (`sshconnect.c` `ssh_proxy_connect`). */
function throughProxy() {
	const filled = { "%": "%", h: conf.HostName, p: conf.Port };
	const line = `exec ${conf.ProxyCommand}`.replace(
		/%([%hp])/g,
		(_, what) => filled[what],
	);
	const jump = spawn(process.env.SHELL || "/bin/sh", ["-c", line], {
		stdio: ["pipe", "pipe", "inherit"],
		env: { ...process.env, PATH: `${scenario.bin}:${process.env.PATH}` },
	});
	jump.stdin.on("error", () => {});
	return new Promise((resolve) => {
		let open = false;
		// the wait for the far side's banner, the jump's own login included
		const limit =
			conf.ConnectTimeout &&
			setTimeout(
				() => {
					jump.kill("SIGHUP");
					die(
						255,
						"Connection timed out during banner exchange\r\nConnection to UNKNOWN port 65535 timed out",
					);
				},
				Number(conf.ConnectTimeout) * (scenario.second ?? 1000),
			);
		jump.stdout.on("data", (chunk) => {
			if (chunk.toString().includes("tunnel")) {
				open = true;
				clearTimeout(limit);
				resolve();
			}
		});
		jump.once("exit", () => {
			if (!open) die(255, "Connection closed by UNKNOWN port 65535");
		});
	});
}

if (conf.ProxyCommand) await throughProxy();

if (!server || server.unreachable)
	die(
		255,
		`ssh: connect to host ${hostLower} port ${port}: ${server?.unreachable === true || !server ? "Connection timed out" : server.unreachable}`,
	);
if (server.hang) await new Promise(forever);

// ---- the host key, before any login ----------------------------------------------------------------------------------------------

const knownHostsFile = conf.UserKnownHostsFile;
const pattern = port === 22 ? host : `[${host}]:${port}`;
const known = readFileSync(knownHostsFile, "utf8")
	.split("\n")
	.filter((line) => line.toLowerCase().startsWith(`${pattern.toLowerCase()} `))
	.map((line) => line.slice(pattern.length + 1).trim());
if (!known.includes(server.hostKey)) {
	if (conf.StrictHostKeyChecking === "accept-new" && known.length === 0)
		writeFileSync(knownHostsFile, `${pattern} ${server.hostKey}\n`);
	else {
		if (known.length > 0)
			err(
				`@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\nOffending ED25519 key in ${knownHostsFile}:1\r\nHost key for ${hostLower} has changed and you have requested strict checking.\r\n`,
			);
		die(255, "Host key verification failed.");
	}
}

// ---- the login -------------------------------------------------------------------------------------------------------------------

/** `readpass.c`: the askpass is a child of this ssh; a failed one is an empty answer. */
function ask(prompt) {
	record({ event: "ask", hop: hopName, prompt, ...snapshot() });
	// without `force` and a display ssh would read the terminal
	if (process.env.SSH_ASKPASS_REQUIRE !== "force") die(255, "no askpass");
	return new Promise((resolve) => {
		const child = spawn(process.env.SSH_ASKPASS, [prompt], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		const chunks = [];
		child.stdout.on("data", (chunk) => chunks.push(chunk));
		child.once("error", () => resolve(""));
		child.once("close", (code) => {
			record({ event: "askpass-ended", hop: hopName, code });
			if (code !== 0) return resolve("");
			const read = Buffer.concat(chunks).subarray(0, 1023).toString("utf8");
			resolve(read.split(/[\r\n]/)[0]);
		});
	});
}

const send = (method, answers) =>
	record({
		event: "send",
		hop: hopName,
		method,
		answers,
		server: `${user}@${host}:${port}`,
	});

const prompts = Number(conf.NumberOfPasswordPrompts ?? 3);
const stalls =
	server.stall === true || (server.stall === "sftp" && argv.includes("-s"));

async function passwordMethod() {
	for (let attempt = 0; attempt < prompts; attempt += 1) {
		if (attempt > 0) err("Permission denied, please try again.\r\n");
		const answer = await ask(`${user}@${hostLower}'s password: `);
		send("password", [answer]);
		if (stalls) await new Promise(silent);
		if (server.slow)
			await new Promise((resolve) => setTimeout(resolve, server.slow));
		if (answer !== server.password) {
			// a server that ends the connection instead of asking again
			if (server.hangup) die(255, server.hangup);
			continue;
		}
		if (server.expired !== "change-request") return true;
		// SSH2_MSG_USERAUTH_PASSWD_CHANGEREQ
		const old = await ask(`Enter ${user}@${hostLower}'s old password: `);
		const next = await ask(`Enter ${user}@${hostLower}'s new password: `);
		send("change", [old, next]);
		return false;
	}
	return false;
}

async function keyboardInteractive() {
	for (let attempt = 0; attempt < prompts; attempt += 1) {
		const rounds = server.kbdint ?? [["Password: "]];
		let accepted = true;
		for (const [round, texts] of rounds.entries()) {
			const answers = [];
			for (const text of texts)
				answers.push(await ask(`(${user}@${hostLower}) ${text}`));
			send("keyboard-interactive", answers);
			if (stalls) await new Promise(silent);
			// the first request takes the password; a further one wants something neod does not have
			accepted = round === 0 && answers[0] === server.password;
			if (!accepted) {
				if (server.hangup) die(255, server.hangup);
				break;
			}
		}
		if (accepted) return true;
	}
	return false;
}

async function logIn() {
	const offersKey = server.methods.includes("publickey");
	if (
		conf.PubkeyAuthentication === "yes" &&
		conf.IdentityFile &&
		conf.IdentityFile !== "none" &&
		offersKey &&
		server.key !== "refused"
	)
		return;
	const preferred = (conf.PreferredAuthentications ?? "").split(",");
	for (const method of preferred) {
		if (!server.methods.includes(method) || conf.BatchMode === "yes") continue;
		if (method === "password" && conf.PasswordAuthentication === "yes") {
			if (await passwordMethod()) return;
		}
		if (
			method === "keyboard-interactive" &&
			conf.KbdInteractiveAuthentication === "yes"
		) {
			if (await keyboardInteractive()) return;
		}
	}
	die(
		255,
		`${user}@${hostLower}: Permission denied (${server.methods.join(",")}).`,
	);
}

// the connection ends after the host key, before any question
if (server.drop) die(255, server.drop);
if (server.handshake)
	await new Promise((resolve) => setTimeout(resolve, server.handshake));
await logIn();
record({ event: "login", hop: hopName });
// `unmarked`: the command could not write its file, which does not stop ssh
if (conf.PermitLocalCommand === "yes" && !server.unmarked)
	spawnSync(process.env.SHELL || "/bin/sh", ["-c", conf.LocalCommand], {
		stdio: "inherit",
	});
for (const signal of ["SIGTERM", "SIGHUP"])
	process.on(signal, () => process.exit(255));

// ---- after the login -------------------------------------------------------------------------------------------------------------

const untilInputEnds = () =>
	new Promise((resolve) => {
		process.stdin.on("end", resolve);
		process.stdin.on("close", resolve);
		process.stdin.on("error", resolve);
		process.stdin.resume();
	});

// a jump host that ends the connection after the login, before the tunnel
if (forward && server.after?.check) {
	err(`${server.after.stderr}\r\n`);
	process.exit(server.after.code);
}

if (forward) {
	const target = /^\[(.+)\]:(\d+)$/.exec(forward);
	const behind = scenario.servers[`${target[1]}:${target[2]}`];
	if (!behind || behind.unreachable) die(255, "stdio forwarding failed");
	record({ event: "forward", hop: hopName });
	// an address that does not answer: the channel is never opened
	if (behind.hang) await new Promise(silent);
	out("tunnel\n");
	await untilInputEnds();
	process.exit(0);
}

if (server.lag) await new Promise((resolve) => setTimeout(resolve, server.lag));
if (server.expired === "no-shell") {
	err(
		"WARNING: Your password has expired.\r\nPassword change required but no TTY available.\r\n",
	);
	process.exit(1);
}
const isCheck = (command ?? "").includes("neod-login:ok");
if (server.after && (!isCheck || server.after.check)) {
	err(`${server.after.stderr}\r\n`);
	process.exit(server.after.code);
}

if (argv.includes("-s")) {
	if (server.sftp) {
		// the test serves SFTP itself, on this socket
		const socket = connect(server.sftp);
		socket.on("error", () => {});
		process.stdin.pipe(socket);
		socket.pipe(process.stdout);
		await new Promise((resolve) => socket.once("close", resolve));
		process.stdout.write("", () => process.exit(0));
		await new Promise(forever);
	}
	process.stdin.once("data", () => {
		out(Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3]));
	});
	await untilInputEnds();
	process.exit(0);
}

const remote = command ?? "";
record({ event: "command", hop: hopName, command: remote });
// logged in, and at work that never ends ("check": the login check's command too)
if (server.busy && (!isCheck || server.busy === "check"))
	await new Promise(silent);
if (server.noShell) die(255, "exec request failed on channel 0");
if (server.stdout !== undefined) {
	out(server.stdout);
	process.exit(server.exit ?? 0);
}
if (remote.includes("neod-login:ok")) {
	out("neod-login:ok\n");
	process.exit(server.exit ?? 0);
}
if (remote.includes("neod-test:done"))
	out("neod-test:system=Linux 6.12.0\nneod-test:tmux=yes\nneod-test:done\n");
else if (remote.includes("neod-key:removed")) out("neod-key:removed\n");
else if (remote.includes("neod-key:ok")) out("neod-key:ok\n");
else if (remote.includes("'neo-paste'")) out("OK /home/user/.neo/paste\n");
else if (remote.includes("'list-sessions'")) out(server.sessions ?? "");
else if (remote.includes("'attach-session'") || argv.includes("-tt")) {
	out("shell$ ");
	await untilInputEnds();
}
process.exit(0);

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, ok, root, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";

// Memory's search index as neo-memory.socket and neo-memory.service on a real systemd (install/stages/80-memory.sh): who
// may ask it, what the process can and cannot reach, and that it comes and goes without neod. No model is downloaded: the
// index finds by words, and that the model's runtime loads inside the unit is checked without one.

const remote = `/var/tmp/neo-memory-test-${process.pid}`;
const SOCKET = "/run/neo-memory/index.sock";
const NODE = "/opt/neo/node/bin/node";
const DROP_IN = "/etc/systemd/system/neo-memory.service.d";
const PROBE = "/opt/neo/memory-probe.cjs";

// Runs as ExecStartPre=, so as a process of the unit, inside its sandbox and its PID namespace: a failed line stops the
// start, and no request is answered. `neod` is the process id of neod's server outside.
const probe = (neod: string) => `
const assert = require("node:assert");
const fs = require("node:fs");
const load = require("node:module").createRequire(fs.realpathSync("/opt/neo/current/app/package.json"));
load("onnxruntime-node");
load("@huggingface/tokenizers");

// no process but itself: nothing of neod's, though both run as neo
assert.strictEqual(process.pid, 1);
assert.deepStrictEqual(fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)), ["1"]);
assert.strictEqual(fs.existsSync("/proc/${neod}"), false, "neod's /proc entry is there");

// neither by their own paths nor through neod's view of the file system
for (const path of ["/var/lib/neo/neo.db", "/var/lib/neo/secret.key", "/etc/neo/neo.env"])
	for (const at of [path, "/proc/${neod}/root" + path])
		assert.throws(() => fs.openSync(at, "r"), undefined, at + " can be opened");
for (const path of ["/var/lib/neo/memory", "/run/docker.sock", "/proc/${neod}/root/run/docker.sock", "/run/neo-helper/helper.sock"])
	assert.strictEqual(fs.existsSync(path), false, path + " is visible");
// the NAS folders neo-helper binds, and /srv: the stacks, and the state volume by its own path
for (const path of ["/var/lib/neonotesnas", "/var/lib/neomemorynas", "/srv"])
	assert.throws(() => fs.readdirSync(path), undefined, path + " can be read");
require("node:net").connect("/run/docker.sock").on("connect", () => process.exit(1)).on("error", () => {});

const links = fs.readFileSync("/proc/net/dev", "utf8").split("\\n").slice(2).filter(Boolean).map((line) => line.split(":")[0].trim());
assert.deepStrictEqual(links.filter((name) => name !== "lo"), [], "a network is there");
assert.match(fs.readFileSync("/proc/self/limits", "utf8"), /Max core file size\\s+0\\s+0/);
fs.accessSync("/var/lib/neo/memory-index", fs.constants.W_OK);
assert.throws(() => fs.accessSync("/var/lib/neo/memory-model", fs.constants.W_OK));

// the search database loads here, and trains an index in a process of its own, as it does for a large project
const app = "/opt/neo/current/app";
const Database = load("better-sqlite3");
const file = "/var/lib/neo/memory-index/probe.db";
const db = new Database(file);
db.loadExtension(app + "/native/vec1.so");
db.pragma("journal_mode = WAL");
db.exec("CREATE VIRTUAL TABLE vectors USING vec1(embedding, kind, time, device); CREATE TABLE trained (rows INTEGER NOT NULL)");
db.prepare("INSERT INTO vectors (cmd, arg) VALUES ('rebuild', ?)").run('{index: "flat", distance: "cos"}');
const add = db.prepare("INSERT INTO vectors (rowid, embedding, kind, time, device) VALUES (?, ?, 'message', 1, 'd')");
for (let i = 1; i <= 600; i++) add.run(BigInt(i), Buffer.from(Float32Array.from({ length: 384 }, (_, d) => Math.sin(i * (d + 1))).buffer));
const child = require("node:child_process").spawn(process.execPath, [app + "/dist/memory/index/train-child.js", file, app + "/native/vec1.so", "1"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
child.on("message", () => child.send("go"));
child.on("exit", (code) => {
	assert.strictEqual(code, 0, "training failed");
	assert.strictEqual(db.prepare("SELECT rows FROM trained").pluck().get(), 600);
	db.close();
	for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
});
`;

interface Reply {
	ok: boolean;
	/** Another one in every process; the process id is always 1 to itself. */
	instance: number;
	hits?: { session: string }[];
}

const client = (user: string, requests: unknown[]) =>
	run([
		"runuser",
		"-u",
		user,
		"--",
		NODE,
		`${remote}/client.mjs`,
		SOCKET,
		JSON.stringify(requests),
	]);

/** Asks as neod does; the unit's own lines come with a failure. */
function ask(...requests: unknown[]): Reply[] {
	const r = client("neo", requests);
	if (r.status !== 0)
		throw new Error(
			`no reply (${r.status}): ${r.err}\n${sh("journalctl -u neo-memory --no-pager -n 40")}`,
		);
	return JSON.parse(r.out);
}

const progress = { op: "progress", to: "live" };
const active = (unit: string) =>
	run(["systemctl", "is-active", "--quiet", unit]).status === 0;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Extra lines for [Service], or none; the socket is left as it is. */
function writeDropIn(lines: string[]) {
	sh(
		lines.length === 0
			? `rm -rf ${DROP_IN} && systemctl daemon-reload`
			: `mkdir -p ${DROP_IN} && printf '%s\\n' '[Service]' ${lines.map((l) => `'${l}'`).join(" ")} > ${DROP_IN}/90-test.conf && systemctl daemon-reload`,
	);
}

/** The same, and a process that runs with them from the next request on. */
function dropIn(lines: string[]) {
	writeDropIn(lines);
	sh(
		"systemctl stop neo-memory.socket neo-memory.service && systemctl reset-failed neo-memory.socket neo-memory.service 2>/dev/null; systemctl start neo-memory.socket",
	);
}

describe.skipIf(skipRealHost)("Memory's search index as a unit", () => {
	let host: NeoHost;

	beforeAll(async () => {
		host = await installNeo(remote, ["home", "terminal", "settings", "memory"]);
		execFileSync("docker", [
			"cp",
			join(root, "tests/integration-real/memory-index-client.mjs"),
			`${container}:${remote}/client.mjs`,
		]);
		sh(`chmod 0644 ${remote}/client.mjs`);
	}, 60 * 60_000);

	afterAll(() => {
		run(["rm", "-rf", DROP_IN, PROBE]);
		if (host) removeNeoHost(host);
	}, 10 * 60_000);

	it("has the socket listening as neo's own, and the folders", () => {
		expect(sh("systemctl is-enabled neo-memory.socket")).toBe("enabled\n");
		expect(active("neo-memory.socket")).toBe(true);
		expect(sh(`stat -c '%a %U:%G' ${SOCKET}`)).toBe("600 neo:neo\n");
		expect(
			sh(
				"stat -c '%a %U:%G' /var/lib/neo/memory-index /var/lib/neo/memory-model /var/lib/neo/memory-restored",
			),
		).toBe("700 neo:neo\n700 neo:neo\n700 neo:neo\n");
	});

	it("refuses another user", () => {
		const r = client("user", [progress]);
		expect(r.status).toBe(1);
		expect(r.err).toContain("EACCES");
	});

	it("is started by the socket and finds an added row by its words", () => {
		const [added, found] = ask(
			{
				op: "add",
				to: "live",
				session: { session: "s1", project: "p1", device: "d1" },
				rows: [
					{
						uuid: "u1",
						number: 1,
						at: 1,
						kind: "message",
						text: "the lighthouse keeper counts the lamps",
					},
				],
				upto: 1,
			},
			{ op: "search", q: "lighthouse", filter: { projects: null } },
		);
		expect(added?.ok).toBe(true);
		expect(found?.hits?.map((hit) => hit.session)).toContain("s1");
		expect(active("neo-memory.service")).toBe(true);
		const show = (name: string) =>
			sh(`systemctl show neo-memory.service -p ${name} --value`).trim();
		expect(show("MemoryMax")).toBe(String(2 * 1024 ** 3));
		expect(show("CPUWeight")).toBe("20");
		expect(show("User")).toBe("neo");
	});

	it("sees from inside no process of neod's, and opens no database, key or Docker socket", () => {
		// what the probe must not reach is there
		sh(
			"test -f /var/lib/neo/neo.db && test -f /var/lib/neo/secret.key && test -S /run/docker.sock && test -d /var/lib/neonotesnas && test -d /var/lib/neomemorynas && test -d /srv",
		);
		const neod = sh("systemctl show neo.service -p MainPID --value").trim();
		expect(Number(neod)).toBeGreaterThan(1);
		execFileSync("docker", ["exec", "-i", container, "tee", PROBE], {
			input: probe(neod),
		});
		sh(`chmod 0644 ${PROBE}`);
		// loads the model's runtime too: the syscall filter lets it in
		dropIn([`ExecStartPre=${NODE} ${PROBE}`]);
		expect(ask(progress)[0]?.ok).toBe(true);
		// and the process that answers is the first of a PID namespace of its own
		const main = sh(
			"systemctl show neo-memory.service -p MainPID --value",
		).trim();
		expect(sh(`grep NSpid /proc/${main}/status`).trim()).toMatch(/\s1$/);
		dropIn([]);
	});

	it("is found by neod by its command, so that a process that hangs can be ended", () => {
		ask(progress);
		const main = sh(
			"systemctl show neo-memory.service -p MainPID --value",
		).trim();
		// hung as it can be: it takes no more signals but the one that ends it
		sh(`kill -STOP ${main}`);
		ok([
			"runuser",
			"-u",
			"neo",
			"--",
			NODE,
			"-e",
			'import("/opt/neo/current/app/dist/memory/index/transport.js").then((m) => m.killIndexProcesses())',
		]);
		sh(
			`for i in $(seq 50); do [ -d /proc/${main} ] || exit 0; sleep 0.1; done; exit 1`,
		);
		expect(active("neo.service")).toBe(true);
	});

	it("keeps the socket when the process cannot start, and answers the next request once it can", () => {
		writeDropIn(["ExecStartPre=/bin/false"]);
		sh("systemctl stop neo-memory.service");
		for (let i = 0; i < 6; i++)
			expect(client("neo", [progress]).status).not.toBe(0);
		expect(active("neo-memory.socket")).toBe(true);
		writeDropIn([]);
		expect(ask(progress)[0]?.ok).toBe(true);
	});

	it("is started again after it was killed, and neod stays up", () => {
		const first = ask(progress)[0]?.instance;
		sh("systemctl kill -s KILL neo-memory.service");
		const second = ask(progress)[0]?.instance;
		expect(second).toBeGreaterThan(0);
		expect(second).not.toBe(first);
		expect(active("neo.service")).toBe(true);
	});

	it("goes when nothing asked for a while, and comes back", async () => {
		dropIn(["Environment=NEO_MEMORY_IDLE_MS=3000"]);
		expect(ask(progress)[0]?.ok).toBe(true);
		const deadline = Date.now() + 60_000;
		while (active("neo-memory.service") && Date.now() < deadline)
			await sleep(1000);
		expect(active("neo-memory.service")).toBe(false);
		expect(active("neo-memory.socket")).toBe(true);
		expect(ask(progress)[0]?.ok).toBe(true);
		dropIn([]);
	});

	it(
		"comes with an update of an installation that had no unit",
		() => {
			sh(
				"systemctl disable --now neo-memory.socket neo-memory.service; rm /etc/systemd/system/neo-memory.socket /etc/systemd/system/neo-memory.service; systemctl daemon-reload",
			);
			// as update/run.sh does it: install.sh of the new release, with the flags it works out for this host
			const updated = run(
				[
					"bash",
					"-c",
					`cd ${remote}/a/neo && . install/update/lib.sh && mapfile -t flags < <(update_flags) && bash install/install.sh "\${flags[@]}"`,
				],
				undefined,
				900_000,
			);
			expect(updated.status, updated.out.slice(-3000)).toBe(0);
			expect(sh("systemctl is-enabled neo-memory.socket")).toBe("enabled\n");
			expect(active("neo-memory.socket")).toBe(true);
			expect(ask(progress)[0]?.ok).toBe(true);
		},
		20 * 60_000,
	);

	it("passes its lines of verify.sh", () => {
		const out = run(["bash", `${remote}/a/neo/install/verify.sh`]).out;
		for (const line of [
			"neo-memory.socket is active",
			"neo-memory.socket starts at boot",
			"the search index socket is 0600 neo:neo",
			"Memory's index and model folders are neo's alone",
			"the neo user gets an answer from the search index",
		])
			expect(out).toContain(`PASS  ${line}`);
	});

	it("is taken away by the uninstaller", () => {
		sh(`bash ${remote}/a/neo/install/uninstall.sh`);
		expect(
			sh(
				"ls /etc/systemd/system/neo-memory.* 2>/dev/null; test -e /run/neo-memory/index.sock && echo socket; true",
			),
		).toBe("");
	});
});

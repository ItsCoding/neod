import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, root, run, sh, skipRealHost } from "./helpers.js";
import { installNeo, type NeoHost, removeNeoHost } from "./neo-host.js";

// Memory's search index as neo-memory.socket and neo-memory.service on a real systemd (install/stages/80-memory.sh): who
// may ask it, what the process can and cannot reach, and that it comes and goes without neod. No model is downloaded: the
// index finds by words, and that the model's runtime loads inside the unit is checked without one.

const remote = `/var/tmp/neo-memory-test-${process.pid}`;
const SOCKET = "/run/neo-memory/index.sock";
const NODE = "/opt/neo/node/bin/node";
const DROP_IN = "/etc/systemd/system/neo-memory.service.d";
const PROBE = "/opt/neo/memory-probe.cjs";

// Runs as ExecStartPre=, so inside the sandbox of the unit: a failed line stops the start, and no request is answered.
const probe = `
const assert = require("node:assert");
const fs = require("node:fs");
const load = require("node:module").createRequire(fs.realpathSync("/opt/neo/current/app/package.json"));
load("onnxruntime-node");
load("@huggingface/tokenizers");
for (const path of ["/var/lib/neo/neo.db", "/var/lib/neo/secret.key", "/var/lib/neo/memory", "/etc/neo/neo.env", "/run/docker.sock", "/run/neo-helper/helper.sock"])
	assert.strictEqual(fs.existsSync(path), false, path + " is visible");
const links = fs.readFileSync("/proc/net/dev", "utf8").split("\\n").slice(2).filter(Boolean).map((line) => line.split(":")[0].trim());
assert.deepStrictEqual(links.filter((name) => name !== "lo"), [], "a network is there");
assert.match(fs.readFileSync("/proc/self/limits", "utf8"), /Max core file size\\s+0\\s+0/);
fs.accessSync("/var/lib/neo/memory-index", fs.constants.W_OK);
assert.throws(() => fs.accessSync("/var/lib/neo/memory-model", fs.constants.W_OK));
`;

interface Reply {
	ok: boolean;
	pid: number;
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

/** Extra lines for [Service], or none, and a process that runs with them from the next request on. */
function dropIn(lines: string[]) {
	sh(
		lines.length === 0
			? `rm -rf ${DROP_IN}`
			: `mkdir -p ${DROP_IN} && printf '%s\\n' '[Service]' ${lines.map((l) => `'${l}'`).join(" ")} > ${DROP_IN}/90-test.conf`,
	);
	sh(
		"systemctl daemon-reload && systemctl stop neo-memory.socket neo-memory.service && systemctl reset-failed neo-memory.socket neo-memory.service 2>/dev/null; systemctl start neo-memory.socket",
	);
}

describe.skipIf(skipRealHost)("Memory's search index as a unit", () => {
	let host: NeoHost;

	beforeAll(async () => {
		host = await installNeo(remote, [
			"home",
			"terminal",
			"settings",
			"memory",
		]);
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

	it("installed with the feature off, the socket is disabled and the folders are neo's", () => {
		expect(
			run(["systemctl", "is-enabled", "neo-memory.socket"]).out.trim(),
		).toBe("disabled");
		expect(active("neo-memory.socket")).toBe(false);
		expect(
			sh(
				"stat -c '%a %U:%G' /var/lib/neo/memory-index /var/lib/neo/memory-model /var/lib/neo/memory-restored",
			),
		).toBe("700 neo:neo\n700 neo:neo\n700 neo:neo\n");
	});

	it("listens after the command of the docs, with nothing running yet", () => {
		sh("systemctl enable --now neo-memory.socket");
		expect(sh(`stat -c '%a %U:%G' ${SOCKET}`)).toBe("600 neo:neo\n");
		expect(active("neo-memory.service")).toBe(false);
	});

	it("refuses another user", () => {
		const r = client("user", [progress]);
		expect(r.status).toBe(1);
		expect(r.err).toContain("EACCES");
		expect(active("neo-memory.service")).toBe(false);
	});

	it("starts with the first request and finds an added row by its words", () => {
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

	it("loads the model's runtime inside its sandbox and sees no database, key, host socket or network", () => {
		execFileSync(
			"docker",
			["exec", "-i", container, "tee", PROBE],
			{ input: probe },
		);
		sh(`chmod 0644 ${PROBE}`);
		dropIn([`ExecStartPre=${NODE} ${PROBE}`]);
		expect(ask(progress)[0]?.ok).toBe(true);
		dropIn([]);
	});

	it("is started again after it was killed, and neod stays up", () => {
		const first = ask(progress)[0]?.pid;
		sh("systemctl kill -s KILL neo-memory.service");
		const second = ask(progress)[0]?.pid;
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

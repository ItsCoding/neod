import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	BoxConnection,
	type BoxState,
} from "../../packages/host/src/box/connection.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import { hostPattern, sshOptions } from "../../packages/host/src/remote/ssh.js";
import { releaseTarball, skipRealHost } from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// Box 1 to a box over real ssh. Box 2 is the second dev-target container: a real sshd, a real `neo` account whose key is forced
// into the agent of the release (the same Node and the same dist/agent/main.js that a release carries), on the layout the
// installer will use (a root-owned key file named in an sshd drop-in with ForceCommand). Box 1 is this test process, which
// reaches the container's published port on 127.0.0.1 with the host's ssh through the real `sshTransport` and `BoxConnection`.
// Not verified here: the installer's own stage for the worker role (its tests are its own), a real second machine, the `from=`
// restriction of the key line (the container sees box 1 as its Docker gateway).

const BOX = "/opt/neo-box";
const KEYS = "/etc/neo/ssh/agent.keys";
const HOST = "127.0.0.1";
const PORT = Number(SECOND_SSH_PORT);

let work = "";
let release = "";
let hostKey = "";
let privateKey = "";
let otherPrivateKey = "";
let otherHostKey = "";
const connections: BoxConnection[] = [];
const transports: { dispose(): Promise<void> }[] = [];

function keypair(name: string): { privateKey: string; publicKey: string } {
	const file = join(work, name);
	execFileSync("ssh-keygen", [
		"-q",
		"-t",
		"ed25519",
		"-N",
		"",
		"-f",
		file,
		"-C",
		name,
	]);
	return {
		privateKey: readFileSync(file, "utf8"),
		publicKey: readFileSync(`${file}.pub`, "utf8")
			.trim()
			.split(" ")
			.slice(0, 2)
			.join(" "),
	};
}

function second(args: string[], input?: string): string {
	const r = runSecond(args, { input });
	if (r.status !== 0)
		throw new Error(`${args.join(" ")} failed (${r.status}): ${r.err}`);
	return r.out;
}

function makeConnection(o: { privateKey?: string; hostKey?: string } = {}): {
	connection: BoxConnection;
	transport: ReturnType<typeof sshTransport>;
} {
	const transport = sshTransport({
		address: HOST,
		port: PORT,
		hostKey: o.hostKey ?? hostKey,
		privateKey: o.privateKey ?? privateKey,
		tmpDir: work,
	});
	transports.push(transport);
	const connection = new BoxConnection({
		name: "box-2",
		release,
		transport,
		timing: {
			reconnectMs: [500, 1000],
			pingIntervalMs: 2000,
			helloTimeoutMs: 20_000,
		},
	});
	connections.push(connection);
	return { connection, transport };
}

function until(
	connection: BoxConnection,
	test: (state: BoxState) => boolean,
	ms = 30_000,
): Promise<BoxState> {
	return new Promise((resolve, reject) => {
		if (test(connection.state)) return resolve(connection.state);
		const timer = setTimeout(() => {
			off();
			reject(
				new Error(
					`still ${connection.state.link} (${connection.state.reason ?? "no reason"})`,
				),
			);
		}, ms);
		const off = connection.onState((state) => {
			if (!test(state)) return;
			clearTimeout(timer);
			off();
			resolve(state);
		});
	});
}

describe.skipIf(skipRealHost)(
	"box 1 to a box over ssh (second dev-target container)",
	() => {
		beforeAll(() => {
			work = mkdtempSync(join(tmpdir(), "neo-box-link-"));
			startSecond();
			// the release: its app folder and its bundled Node, where the forced command expects them
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
			const nodeTar = readdirSync(join(work, "neo", "node")).find((n) =>
				/^node-v.*-linux-arm64\.tar\.xz$/.test(n),
			);
			if (!nodeTar) throw new Error("the release has no Node for arm64");
			mkdirSync(join(work, "nodex"));
			execFileSync("tar", [
				"-xJf",
				join(work, "neo", "node", nodeTar),
				"-C",
				join(work, "nodex"),
			]);
			const nodeDir = readdirSync(join(work, "nodex"))[0] ?? "";
			second(["rm", "-rf", BOX]);
			second(["mkdir", "-p", BOX]);
			execFileSync("docker", [
				"cp",
				join(work, "nodex", nodeDir),
				`${SECOND_NAME}:${BOX}/node`,
			]);
			execFileSync("docker", [
				"cp",
				join(work, "neo", "app"),
				`${SECOND_NAME}:${BOX}/app`,
			]);
			execFileSync("docker", [
				"cp",
				join(work, "neo", "VERSION"),
				`${SECOND_NAME}:${BOX}/VERSION`,
			]);
			release = second(["cat", `${BOX}/VERSION`]).trim();

			// the account, the key file and the forced command, as the worker role of the installer lays them out
			const key = keypair("box1-control");
			privateKey = key.privateKey;
			otherPrivateKey = keypair("not-authorized").privateKey;
			otherHostKey = keypair("other-host").publicKey;
			if (runSecond(["id", "neo"]).status !== 0)
				second([
					"useradd",
					"--create-home",
					"--shell",
					"/bin/sh",
					"--password",
					"*",
					"neo",
				]);
			second(["mkdir", "-p", "/etc/neo/ssh"]);
			second(
				["sh", "-c", `cat > ${KEYS} && chmod 644 ${KEYS}`],
				`restrict ${key.publicKey} box1-control\n`,
			);
			second(
				["sh", "-c", "cat > /etc/ssh/sshd_config.d/zz-neo-agent-test.conf"],
				[
					"Match User neo",
					`\tAuthorizedKeysFile ${KEYS}`,
					"\tPasswordAuthentication no",
					"\tKbdInteractiveAuthentication no",
					"\tAllowTcpForwarding no",
					"\tX11Forwarding no",
					"\tPermitTTY no",
					`\tForceCommand ${BOX}/node/bin/node ${BOX}/app/dist/agent/main.js`,
					"",
				].join("\n"),
			);
			second(["sshd", "-t"]);
			second(["systemctl", "reload", "ssh"]);
			hostKey = second(["cat", "/etc/ssh/ssh_host_ed25519_key.pub"])
				.trim()
				.split(" ")
				.slice(0, 2)
				.join(" ");
		}, 900_000);

		afterAll(async () => {
			await Promise.all(connections.splice(0).map((c) => c.stop()));
			await Promise.all(transports.splice(0).map((t) => t.dispose()));
			stopSecond();
			if (work) rmSync(work, { recursive: true, force: true });
		}, 300_000);

		it("goes online on the release of the box, and the box tells who it is", async () => {
			const { connection } = makeConnection();
			connection.start();
			const state = await until(connection, (s) => s.link === "online");
			expect(state.release).toBe(release);
			const info = await connection.request("box.info", {});
			expect(info.hostName).toBe(second(["hostname"]).trim());
			expect(info.address).toBe(addressOf(SECOND_NAME));
			expect(info.threads).toBeGreaterThan(0);
			expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
			// the helper gate is closed: nothing is on the allow-list yet
			await expect(
				connection.call("helper.call", { op: "power.read", args: {} }, {}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}, 120_000);

		it("reads its live values with the real drivers, in an answer far below the line limit", async () => {
			const { connection } = makeConnection();
			connection.start();
			await until(connection, (s) => s.link === "online");
			const reading = await connection.request("activity.read", {
				facts: true,
			});
			expect(reading.host?.memory.total).toBeGreaterThan(0);
			expect(reading.scopes?.available).toBe(true);
			expect(reading.scopes?.scopes.length).toBeGreaterThan(0);
			expect(reading.hardware?.threads.length).toBeGreaterThan(0);
			expect(reading.facts?.mounts.length).toBeGreaterThan(0);
			expect(reading.hardwareFacts?.threadCount).toBeGreaterThan(0);
			// this box runs the agent only: no neo-helper for the power counters or the processes
			expect(reading.power).toBeNull();
			expect(reading.powerIssue).toBe("no-helper");
			const listing = await connection.request("activity.tcp", {});
			expect(listing.sockets.every((s) => !s.nas)).toBe(true);
			await expect(
				connection.request("activity.procs", { describe: [] }),
			).rejects.toMatchObject({ code: "UNAVAILABLE" });
			const bytes = Buffer.byteLength(JSON.stringify(reading));
			console.log(`activity.read: ${bytes} bytes`);
			expect(bytes).toBeLessThan(200_000);
		}, 180_000);

		it("the key only ever reaches the agent: a command of its own is not run", () => {
			const files = join(work, "forced");
			mkdirSync(files);
			writeFileSync(join(files, "id"), `${privateKey.trim()}\n`, {
				mode: 0o600,
			});
			writeFileSync(
				join(files, "known_hosts"),
				`${hostPattern(HOST, PORT)} ${hostKey}\n`,
			);
			// ssh is asked to run `id -u; echo owned`; the box runs the agent instead
			const forced = spawnSync(
				"ssh",
				[
					...sshOptions(
						{ port: PORT, hostKey },
						{ keyFile: `${files}/id`, knownHostsFile: `${files}/known_hosts` },
					),
					"-T",
					"-l",
					"neo",
					"--",
					HOST,
					"id -u; echo owned",
				],
				{ encoding: "utf8", input: "", timeout: 60_000 },
			);
			expect(forced.stdout.startsWith('{"v":1,')).toBe(true);
			expect(forced.stdout).not.toContain("owned");
			expect(forced.stdout).not.toMatch(/^\d+$/m);
		}, 120_000);

		it("a host key that is not the stored one is refused and not retried", async () => {
			const { connection } = makeConnection({ hostKey: otherHostKey });
			connection.start();
			const state = await until(connection, (s) => s.link === "refused");
			expect(state.reason).toMatch(/host key/);
			await new Promise((r) => setTimeout(r, 2500));
			expect(connection.state.link).toBe("refused");
		}, 120_000);

		it("a key the box does not know is refused", async () => {
			const { connection } = makeConnection({ privateKey: otherPrivateKey });
			connection.start();
			const state = await until(connection, (s) => s.link === "refused");
			expect(state.reason).toMatch(/rejected neod's key/);
		}, 120_000);

		it("an agent that is killed comes back and a resync follows", async () => {
			const { connection } = makeConnection();
			const events: string[] = [];
			connection.onEvent((e) => events.push(e.topic));
			connection.start();
			await until(connection, (s) => s.link === "online");
			second(["pkill", "-f", `${BOX}/app/dist/agent/main.js`]);
			await until(connection, (s) => s.link === "offline");
			await expect(connection.request("box.ping", {})).rejects.toMatchObject({
				code: "UNAVAILABLE",
			});
			await until(connection, (s) => s.link === "online");
			expect((await connection.request("box.ping", {})).t).toBeGreaterThan(0);
			expect(events).toContain("resync");
		}, 180_000);

		it("dispose removes the key folder", async () => {
			const before = readdirSync(work).filter((n) => n.startsWith("neo-box-"));
			expect(before.length).toBeGreaterThan(0);
			await Promise.all(connections.splice(0).map((c) => c.stop()));
			await Promise.all(transports.splice(0).map((t) => t.dispose()));
			expect(readdirSync(work).filter((n) => n.startsWith("neo-box-"))).toEqual(
				[],
			);
			expect(existsSync(work)).toBe(true);
		}, 60_000);
	},
);

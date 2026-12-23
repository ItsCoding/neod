import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	ok,
	releaseTarball,
	removeGateway,
	removeNeo,
	run,
	skipRealHost,
} from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";
import { Api, waitFor } from "./vm-api.js";

const NODE = "/opt/neo/node/bin/node";

// Adding a box on real hosts. The main dev-target container is box 1: the release installed as a panel, the owner signed in. The
// second container is a fresh Debian 13 that is NOT installed: the owner's command, exactly as the panel shows it, turns it into a
// box (plus the three installer flags a container needs: no KVM, no NIC to bridge, no Tailscale). Covers the command, the checksum
// of the script, the installer's worker role through the real download, the proof, the first hello over real ssh, a command that
// cannot be used twice, and removing the box (the box deletes the keys box 1 used).
// A red run can also mean a full disk: the setup script refuses below 8 GiB free on / (MIN_FREE_KB), and each run builds a release,
// so the Docker VM needs about 20 GB free. Read "less than 8 GiB are free on /" in the output as that, not as a bug.
// Not covered here: a reboot or switch-off (they would stop the container's systemd), Wake-on-LAN, a second real machine.

const remote = "/var/tmp/neo-adopt-test";
const PASSWORD = "an owner password for the test";
// --no-docker: Docker on a box is worker-docker.test.ts; here it would only add its download to the run.
const FLAGS = "--allow-tcg --skip-bridge --no-tailscale --no-docker";
const PANEL_FLAGS = [
	"--no-docker",
	"--no-tailscale",
	"--skip-gateway",
	"--no-nas",
	"--no-cloudflared",
	"--no-netflows",
];

interface BoxView {
	id: string;
	name: string;
	link: string;
	address: string;
	release: string | null;
	canWake: boolean;
}

describe.skipIf(skipRealHost)("adding a box", () => {
	let work = "";
	let box1Address = "";
	let box2Address = "";
	let id = "";
	let command = "";
	const api = new Api();

	const boxes = () => api.query<BoxView[]>("boxes.list");
	/** How many private keys of this box the panel's secret store holds (a failed query fails the test, it is never read as zero). */
	const sealedKeys = (box: string): number => {
		const r = run([
			NODE,
			"--no-warnings",
			"-e",
			`const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/var/lib/neo/neo.db',{readOnly:true});console.log(JSON.stringify(db.prepare("select count(*) as n from sealed_secret where name like ?").get('box/${box}/%')))`,
		]);
		expect(r.status, r.err).toBe(0);
		return (JSON.parse(r.out) as { n: number }).n;
	};
	const keyHashes = () =>
		runSecond([
			"sha256sum",
			"/etc/neo/ssh/agent.keys",
			"/etc/neo/ssh/terminal.keys",
		]);
	const confirmed = <T>(path: string, body: unknown): T => {
		api.do("auth.confirm", { password: PASSWORD });
		return api.do<T>(path, body);
	};

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-adopt-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		stopSecond();
		startSecond();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		// a gateway or cloudflared that an earlier file of the shard left installed (the uninstaller keeps them by design) fails the
		// verify.sh of a panel installed without them
		removeGateway();
		box1Address = addressOf(container);
		box2Address = addressOf(SECOND_NAME);
	}, 60 * 60_000);

	afterAll(() => {
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote]);
		stopSecond();
		rmSync(work, { recursive: true, force: true });
	}, 600_000);

	it(
		"installs box 1 as a panel with its packed release, and the owner signs in",
		async () => {
			const r = run(
				[
					"bash",
					`${remote}/a/neo/install/install.sh`,
					"--yes",
					"--allow-tcg",
					"--skip-bridge",
					...PANEL_FLAGS,
				],
				undefined,
				1_800_000,
			);
			expect(r.status, r.err + r.out).toBe(0);
			api.signIn(r.out, PASSWORD);
			await api.waitHealthy();
			const packages = run(["bash", "-c", "ls /opt/neo/packages"]).out;
			expect(packages).toMatch(/neo-.*-linux-(amd64|arm64)\.tar\.gz/);
			// with nothing added, the list is this server alone and nothing needs the owner
			expect(boxes().map((b) => b.id)).toEqual(["local"]);
			// (a nearly full disk of the test host may add its own item: only boxes count here)
			expect(
				api
					.query<{ id: string }[]>("attention.list")
					.filter((i) => i.id.startsWith("box-")),
			).toEqual([]);
		},
		30 * 60_000,
	);

	it("the setup routes answer nothing while no adoption is open", () => {
		const body = JSON.stringify({
			machineId: "0".repeat(32),
			hmac: "0".repeat(64),
		});
		// the answer of the route itself ("This setup is not open"), not the 404 of a route that is not mounted
		for (const [method, suffix] of [
			["GET", "script"],
			["GET", "release"],
			["POST", "check"],
		] as const) {
			const r = run([
				"curl",
				"-sS",
				"-w",
				"\n%{http_code}",
				"-X",
				method,
				...(method === "POST"
					? ["-H", "content-type: application/json", "--data", body]
					: []),
				`http://127.0.0.1:8080/api/boxes/setup/box-0a1b2c3d/${suffix}`,
			]);
			const lines = r.out.trim().split("\n");
			expect(lines.at(-1), `${method} ${suffix}`).toBe("404");
			expect(lines.slice(0, -1).join("\n"), `${method} ${suffix}`).toContain(
				"This setup is not open",
			);
		}
	});

	it("shows one command, with the address of box 1 and a checksum of the script", () => {
		const started = confirmed<{
			id: string;
			command: string;
			expiresAt: number;
		}>("boxes.addStart", { name: "box-2", color: "teal" });
		id = started.id;
		command = started.command;
		expect(id).toMatch(/^box-[0-9a-f]{8}$/);
		expect(command).toContain(
			`http://${box1Address}:8080/api/boxes/setup/${id}/script`,
		);
		expect(command).toMatch(
			/echo '[0-9a-f]{64} {2}neo-setup\.sh' \| sha256sum -c -/,
		);
		expect(command).toMatch(/sudo bash neo-setup\.sh [0-9a-f]{64}$/);
		expect(started.expiresAt).toBeGreaterThan(Date.now());
		expect(api.query("boxes.addState", { id })).toBe("waiting");
	});

	it("a command whose checksum is wrong stops before anything runs", () => {
		const bad = command.replace(
			/echo '[0-9a-f]{64}/,
			`echo '${"0".repeat(64)}`,
		);
		const r = runSecond(
			["bash", "-c", `cd /var/tmp && rm -f neo-setup.sh && ${bad}`],
			{
				timeoutMs: 120_000,
			},
		);
		expect(r.status).not.toBe(0);
		expect(r.out + r.err).not.toContain("Installing neo");
		expect(
			runSecond(["bash", "-c", "test -e /etc/neo/neo.env"]).status,
		).not.toBe(0);
	}, 180_000);

	it(
		"the command, as shown, turns a fresh host into a box that is online",
		async () => {
			const r = runSecond(
				[
					"bash",
					"-c",
					`cd /var/tmp && rm -f neo-setup.sh && ${command} ${FLAGS}`,
				],
				{ timeoutMs: 2_400_000 },
			);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain(
				"Done. The panel now shows this computer as a box.",
			);
			// the secret is printed nowhere on the new host
			const secret = /neo-setup\.sh ([0-9a-f]{64})$/.exec(command)?.[1] ?? "";
			expect(secret).not.toBe("");
			expect(r.out + r.err).not.toContain(secret);
			expect(api.query("boxes.addState", { id })).toBe("done");
			const box = await waitFor(
				"the box to be online",
				() => boxes().find((b) => b.id === id && b.link === "online"),
				60_000,
			);
			expect(box).toMatchObject({ name: "box-2", address: box2Address });
			expect(box.release).toBe(
				run(["cat", "/opt/neo/current/VERSION"]).out.trim(),
			);
			// (a nearly full disk of the test host may add its own item: only boxes count here)
			expect(
				api
					.query<{ id: string }[]>("attention.list")
					.filter((i) => i.id.startsWith("box-")),
			).toEqual([]);
		},
		45 * 60_000,
	);

	it("a new command run on a host that is a box already is refused before any key is touched", () => {
		const before = keyHashes();
		expect(before.status, before.err).toBe(0);
		expect(sealedKeys(id)).toBe(2);
		const second = confirmed<{ id: string; command: string }>(
			"boxes.addStart",
			{ name: "box-3", color: "red" },
		);
		const r = runSecond(
			[
				"bash",
				"-c",
				`cd /var/tmp && rm -f neo-setup.sh && ${second.command} ${FLAGS}`,
			],
			{ timeoutMs: 300_000 },
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("already added as a box");
		expect(r.out + r.err).not.toContain("Downloading the neo release");
		// the key files are byte for byte what box 1 made for the first adoption, and the first box is still online
		expect(keyHashes().out).toBe(before.out);
		expect(boxes().find((b) => b.id === id)?.link).toBe("online");
		// the offer stays open for another computer until the owner cancels it; cancelling it leaves the first box's keys alone
		expect(api.query("boxes.addState", { id: second.id })).not.toBe("done");
		api.do("boxes.addCancel", { id: second.id });
		expect(sealedKeys(id)).toBe(2);
		expect(sealedKeys(second.id)).toBe(0);
		expect(boxes().filter((b) => b.id !== "local")).toHaveLength(1);
	}, 360_000);

	it("the new host is a worker that only box 1 can use, with the keys box 1 made", () => {
		const keys = runSecond(["cat", "/etc/neo/ssh/agent.keys"]).out;
		expect(keys).toContain(`from="${box1Address}"`);
		expect(keys).toContain("restrict");
		expect(
			runSecond(["grep", "-x", "NEO_ROLE=worker", "/etc/neo/neo.env"]).status,
		).toBe(0);
		expect(
			runSecond(["systemctl", "is-active", "neo.service"]).out.trim(),
		).not.toBe("active");
		// the private keys never reached it. A worker has all four folders (stage 20 makes /var/lib/neo too) and root reads all
		// in them, so status 1 and no message is grep having looked everywhere and found nothing.
		const found = runSecond([
			"grep",
			"-rlx",
			"-e",
			"-----BEGIN OPENSSH PRIVATE KEY-----",
			"/etc/neo",
			"/opt/neo",
			"/var/lib/neo",
			"/var/tmp",
		]);
		expect(found).toEqual({ status: 1, out: "", err: "" });
	});

	it("the same command cannot be used again", () => {
		const r = runSecond(
			["bash", "-c", `cd /var/tmp && rm -f neo-setup.sh && ${command}`],
			{
				timeoutMs: 120_000,
			},
		);
		expect(r.status).not.toBe(0);
		expect(boxes().filter((b) => b.id !== "local")).toHaveLength(1);
	}, 180_000);

	it("a name in use is refused for a second box", () => {
		api.do("auth.confirm", { password: PASSWORD });
		const answer = api.mutate("boxes.addStart", {
			name: "BOX-2",
			color: "red",
		});
		expect(answer.error?.message).toContain("already in use");
	});

	it("removing the box has it delete the keys, so box 1 cannot come in again", async () => {
		// both key files are there before the removal, so the empty folder afterwards proves the removal did it
		expect(
			runSecond(["bash", "-c", "ls /etc/neo/ssh"])
				.out.trim()
				.split("\n")
				.sort(),
		).toEqual(["agent.keys", "terminal.keys"]);
		const done = confirmed<{ released: boolean }>("boxes.remove", {
			id,
			forget: false,
		});
		expect(done).toEqual({ released: true });
		expect(boxes().map((b) => b.id)).toEqual(["local"]);
		expect(runSecond(["bash", "-c", "ls /etc/neo/ssh"]).out.trim()).toBe("");
		// box 2 itself is still there and still a box: nothing on it was stopped
		expect(
			runSecond(["systemctl", "is-active", "ssh.service"]).out.trim(),
		).toBe("active");
		// and the panel keeps no key for it
		expect(sealedKeys(id)).toBe(0);
	}, 120_000);

	it("neo box leave deletes the key files that are there, and says so", () => {
		// the removal above took the keys: put two key files back, then let go of the panel by hand
		for (const name of ["agent.keys", "terminal.keys"])
			expect(
				runSecond(
					[
						"bash",
						"-c",
						`cat > /etc/neo/ssh/${name} && chmod 0600 /etc/neo/ssh/${name}`,
					],
					{ input: 'restrict,from="192.0.2.1" ssh-ed25519 AAAAexample\n' },
				).status,
			).toBe(0);
		expect(
			runSecond(["bash", "-c", "ls /etc/neo/ssh"])
				.out.trim()
				.split("\n")
				.sort(),
		).toEqual(["agent.keys", "terminal.keys"]);
		const r = runSecond(["neo", "box", "leave"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("can no longer reach this host");
		expect(runSecond(["bash", "-c", "ls /etc/neo/ssh"]).out.trim()).toBe("");
		// with nothing left it is still done
		expect(runSecond(["neo", "box", "leave"]).status).toBe(0);
	});
});

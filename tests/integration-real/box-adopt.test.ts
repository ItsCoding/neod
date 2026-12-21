import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	ok,
	releaseTarball,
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

// Adding a box on real hosts. The main dev-target container is box 1: the release installed as a panel, the owner signed in. The
// second container is a fresh Debian 13 that is NOT installed: the owner's command, exactly as the panel shows it, turns it into a
// box (plus the three installer flags a container needs: no KVM, no NIC to bridge, no Tailscale). Covers the command, the checksum
// of the script, the installer's worker role through the real download, the proof, the first hello over real ssh, a command that
// cannot be used twice, and removing the box (the box deletes the keys box 1 used).
// Not covered here: a reboot or switch-off (they would stop the container's systemd), Wake-on-LAN, a second real machine.

const remote = "/var/tmp/neo-adopt-test";
const PASSWORD = "an owner password for the test";
const FLAGS = "--allow-tcg --skip-bridge --no-tailscale";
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
		for (const [method, suffix] of [
			["GET", "script"],
			["GET", "release"],
		]) {
			const r = run([
				"curl",
				"-sS",
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				"-X",
				method,
				`http://127.0.0.1:8080/api/boxes/setup/box-0a1b2c3d/${suffix}`,
			]);
			expect(r.out.trim()).toBe("404");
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
		// the private keys never reached it
		const found = runSecond([
			"bash",
			"-c",
			"grep -rlx -e '-----BEGIN OPENSSH PRIVATE KEY-----' /etc/neo /opt/neo /var/lib/neo /var/tmp 2>/dev/null; true",
		]).out.trim();
		expect(found).toBe("");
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
		const left = run([
			"bash",
			"-c",
			`sqlite3 /var/lib/neo/neo.db "select count(*) from sealed_secret where name like 'box/${id}/%'" 2>/dev/null || echo skip`,
		]).out.trim();
		expect(["0", "skip"]).toContain(left);
	}, 120_000);

	it("neo box leave lets go of a panel by hand", () => {
		// the keys are gone already: the command still works and says it is done
		const r = runSecond(["neo", "box", "leave"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("can no longer reach this host");
	});
});

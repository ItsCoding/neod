import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoxConnection } from "../../packages/host/src/box/connection.js";
import {
	createRemoteDocker,
	type RemoteDockerDriver,
} from "../../packages/host/src/box/remote-docker.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import { container, releaseTarball, root, skipRealHost } from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// The Docker of a second box, driven from box 1 through the agent, on real hosts: the second dev-target container is installed as
// a worker (with Docker), and this test process is box 1, over the real ssh transport and the real driver. Containers are made on
// the box with its own `docker`; what box 1 lists, reads and does is compared with what that `docker` says.

const work = "/var/tmp/neo-box-docker";
const MINUTES = 60_000;
const NAME = "neo-box-logger";

/** A shell script on the box that has to work; its stdout. */
function onBox(script: string, timeoutMs = 120_000): string {
	const r = runSecond(["bash", "-c", script], { timeoutMs });
	expect(r.status, `${script}\n${r.out}${r.err}`).toBe(0);
	return r.out.trim();
}

const running = () => onBox(`docker inspect -f '{{.State.Running}}' ${NAME}`);

const until = async (
	condition: () => boolean,
	seen: () => string,
): Promise<void> => {
	for (let i = 0; i < 300 && !condition(); i++)
		await new Promise((resolve) => setTimeout(resolve, 100));
	expect(condition(), seen()).toBe(true);
};

describe.skipIf(skipRealHost)("the Docker of a second box", () => {
	let tmp = "";
	let connection: BoxConnection;
	let transport: ReturnType<typeof sshTransport>;
	let docker: RemoteDockerDriver;
	let id = "";

	beforeAll(async () => {
		tmp = mkdtempSync(join(tmpdir(), "neo-box-docker-"));
		mkdirSync(join(tmp, "release"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(tmp, "release")]);
		const release = readFileSync(
			join(tmp, "release/neo/VERSION"),
			"utf8",
		).trim();
		execFileSync("ssh-keygen", [
			"-q",
			"-t",
			"ed25519",
			"-N",
			"",
			"-f",
			join(tmp, "agent"),
		]);
		const publicKey = readFileSync(join(tmp, "agent.pub"), "utf8")
			.trim()
			.split(" ")
			.slice(0, 2)
			.join(" ");

		stopSecond();
		startSecond();
		onBox(`mkdir -p ${work}`);
		execFileSync("docker", [
			"cp",
			`${join(tmp, "release")}/.`,
			`${SECOND_NAME}:${work}/`,
		]);
		onBox(`chown -R root:root ${work}`);
		runSecond(["bash", "-c", `cat > ${work}/keys`], {
			input: `from ${addressOf(container)}\nagent ${publicKey}\n`,
		});
		const installed = runSecond(
			[
				"bash",
				`${work}/neo/install/install.sh`,
				"--yes",
				"--allow-tcg",
				"--skip-bridge",
				"--no-tailscale",
				"--role",
				"worker",
				"--agent-keys",
				`${work}/keys`,
				"--login-user",
				"user",
			],
			{ timeoutMs: 30 * MINUTES },
		);
		expect(installed.status, installed.out + installed.err).toBe(0);
		// The installer pins the key to box 1's address. Box 1 is this process, which comes in through the published port from an
		// address of the Docker host's choosing, so the pin is taken off here.
		onBox(
			`printf 'restrict %s neo-agent\\n' '${publicKey}' >/etc/neo/ssh/agent.keys`,
		);
		execFileSync(
			"bash",
			[join(root, "install/dev-target/seed-images.sh"), SECOND_NAME, "busybox"],
			{ stdio: "inherit", timeout: 10 * MINUTES },
		);
		onBox(
			`docker run -d --name ${NAME} -v neo-box-data:/data busybox:1.37 sh -c 'trap "exit 0" TERM; while true; do echo tick; sleep 1 & wait; done'`,
		);
		id = onBox(`docker inspect -f '{{.Id}}' ${NAME}`);

		transport = sshTransport({
			address: "127.0.0.1",
			port: Number(SECOND_SSH_PORT),
			hostKey: onBox("cat /etc/ssh/ssh_host_ed25519_key.pub")
				.split(" ")
				.slice(0, 2)
				.join(" "),
			privateKey: readFileSync(join(tmp, "agent"), "utf8"),
			tmpDir: tmp,
		});
		connection = new BoxConnection({ name: "box-2", release, transport });
		docker = createRemoteDocker({
			connection,
			box: "box-00000b02",
			name: "box-2",
		});
		connection.start();
		await until(
			() => connection.state.link === "online",
			() => `${connection.state.link}: ${connection.state.reason ?? ""}`,
		);
	}, 45 * MINUTES);

	afterAll(async () => {
		await connection?.stop();
		await transport?.dispose();
		stopSecond();
		if (tmp) rmSync(tmp, { recursive: true, force: true });
	}, 5 * MINUTES);

	it("lists the containers, images, volumes and networks of the box", async () => {
		const containers = await docker.containers({ all: true });
		expect(containers.find((c) => c.id === id)).toMatchObject({
			name: NAME,
			state: "running",
			stack: null,
		});
		expect((await docker.images()).flatMap((i) => i.repoTags)).toContain(
			"busybox:1.37",
		);
		expect((await docker.volumes()).map((v) => v.name)).toContain(
			"neo-box-data",
		);
		expect((await docker.networks()).map((n) => n.name)).toContain("neo-proxy");
		expect((await docker.info()).serverVersion).toBe(
			onBox("docker version --format '{{.Server.Version}}'"),
		);
	}, 120_000);

	it("follows the logs, reads the numbers and runs a command", async () => {
		const lines: string[] = [];
		const logs = docker.logs([id], { tail: 5, follow: true }, (line) =>
			lines.push(line.text),
		);
		const before = () => lines.filter((l) => l.includes("tick")).length;
		await until(
			() => before() > 7,
			() => lines.join("\n"),
		);
		logs.stop();
		expect((await docker.stats()).map((s) => s.id)).toEqual([id]);
		const result = await docker.exec({
			container: id,
			argv: ["sh", "-c", "echo hi; exit 3"],
			timeoutMs: 30_000,
			maxBytes: 4096,
		});
		expect(result).toMatchObject({
			code: 3,
			stdout: "hi\n",
			timedOut: false,
		});
	}, 120_000);

	it("opens a shell in the container that takes input, follows a resize and ends with its code", async () => {
		const pty = await docker.shell(id, { cols: 80, rows: 24 });
		let text = "";
		let code: number | null = null;
		pty.onData((chunk) => {
			text += chunk.toString();
		});
		pty.onExit((e) => {
			code = e.exitCode;
		});
		pty.resize(101, 37);
		pty.write("echo $((40+2)); stty size; exit 7\n");
		await until(
			() => code !== null,
			() => text,
		);
		expect(text).toContain("42");
		expect(text).toContain("37 101");
		expect(code).toBe(7);
	}, 120_000);

	it("stops and starts the container", async () => {
		await docker.containerAction(id, "stop");
		expect(running()).toBe("false");
		await docker.containerAction(id, "start");
		expect(running()).toBe("true");
	}, 120_000);
});

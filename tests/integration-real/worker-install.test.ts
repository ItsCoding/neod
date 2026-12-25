import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	releaseTarball,
	releaseVersion,
	skipRealHost,
} from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	startSecond,
	stopSecond,
} from "./second-target.js";

// The worker role of the installer on a real host: the main dev-target container plays box 1 (it holds the keys and runs the ssh client),
// a second container is installed as the worker. Covers a fresh worker install that verifies with 0 failed, a second run, an update, the
// refusals of the role, what the agent key can and cannot do, a connection from another address and the uninstall.
// Until the agent (apps/server/src/agent) is in the release, a stand-in prints the hello of the active release.

const work = "/var/tmp/neo-worker-test";
const SSH = [
	"-o",
	"StrictHostKeyChecking=no",
	"-o",
	"UserKnownHostsFile=/dev/null",
	"-o",
	"BatchMode=yes",
	"-o",
	"IdentitiesOnly=yes",
	"-o",
	"ConnectTimeout=10",
	"-o",
	"LogLevel=ERROR",
];

/** A command in box 1 (the main container). */
function box1(args: string[], timeoutMs = 60_000) {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		timeout: timeoutMs,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const STUB_AGENT = [
	"// stand-in for apps/server/src/agent/main.ts: the hello of the active release, then it ends with its input",
	'const fs = process.getBuiltinModule("node:fs");',
	'const release = fs.readFileSync("/opt/neo/current/VERSION", "utf8").trim();',
	'process.stdout.write(`${JSON.stringify({ v: 1, release, machineId: "stub", role: "worker" })}\\n`);',
	'process.stdin.on("end", () => process.exit(0));',
	"process.stdin.resume();",
	"",
].join("\n");

describe.skipIf(skipRealHost)("worker install", () => {
	let tmp = "";
	let version = "";
	let version2 = "";
	let box1Address = "";
	let workerAddress = "";
	const install = (dir: string, ...flags: string[]) =>
		runSecond(
			[
				"bash",
				`${dir}/neo/install/install.sh`,
				"--yes",
				"--allow-tcg",
				"--skip-bridge",
				"--no-tailscale",
				// Docker on a box is worker-docker.test.ts
				"--no-docker",
				...flags,
			],
			{ timeoutMs: 1_800_000 },
		);
	const sshAs = (key: string, target: string, ...rest: string[]) =>
		box1(["ssh", ...SSH, "-n", "-i", `${work}/${key}`, target, ...rest]);
	const verified = (out: string) => /verify: \d+ passed, 0 failed/.test(out);

	beforeAll(() => {
		version = releaseVersion();
		version2 = `${version}-update`;
		tmp = mkdtempSync(join(tmpdir(), "neo-worker-test-"));
		mkdirSync(join(tmp, "a"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(tmp, "a")]);
		const agent = join(tmp, "a/neo/app/dist/agent/main.js");
		if (!existsSync(agent)) {
			mkdirSync(join(tmp, "a/neo/app/dist/agent"), { recursive: true });
			writeFileSync(agent, STUB_AGENT);
		}
		// the second release is the same build under another version
		cpSync(join(tmp, "a"), join(tmp, "b"), {
			recursive: true,
			verbatimSymlinks: true,
		});
		writeFileSync(join(tmp, "b/neo/VERSION"), `${version2}\n`);
		const appPkg = join(tmp, "b/neo/app/package.json");
		const json = JSON.parse(readFileSync(appPkg, "utf8"));
		json.version = version2;
		writeFileSync(appPkg, JSON.stringify(json));

		stopSecond();
		startSecond();
		runSecond(["mkdir", "-p", `${work}/a`, `${work}/b`]);
		for (const d of ["a", "b"])
			execFileSync("docker", [
				"cp",
				`${tmp}/${d}/.`,
				`${SECOND_NAME}:${work}/${d}/`,
			]);
		box1Address = addressOf(container);
		workerAddress = addressOf(SECOND_NAME);
		// box 1's two keys, made in the main container
		box1(["rm", "-rf", work]);
		box1(["mkdir", "-p", work]);
		for (const k of ["agent", "terminal"]) {
			const r = box1([
				"ssh-keygen",
				"-q",
				"-t",
				"ed25519",
				"-N",
				"",
				"-f",
				`${work}/${k}`,
			]);
			if (r.status !== 0) throw new Error(`ssh-keygen: ${r.err}`);
		}
		const pub = (k: string) =>
			box1(["cat", `${work}/${k}.pub`])
				.out.trim()
				.split(" ")
				.slice(0, 2)
				.join(" ");
		const keys = `from ${box1Address}\nagent ${pub("agent")}\nterminal ${pub("terminal")}\n`;
		runSecond(["bash", "-c", `cat > ${work}/keys`], { input: keys });
	}, 30 * 60_000);

	afterAll(() => {
		rmSync(tmp, { recursive: true, force: true });
		box1(["rm", "-rf", work]);
		stopSecond();
	});

	it("installs as a worker, verifies with 0 failed and prints no secret", () => {
		const r = install(
			`${work}/a`,
			"--role",
			"worker",
			"--agent-keys",
			`${work}/keys`,
			"--login-user",
			"user",
		);
		expect(r.status, r.out + r.err).toBe(0);
		expect(verified(r.out), r.out).toBe(true);
		expect(r.out).toContain("stage 90-first-run skipped (worker role)");
		expect(r.out).toContain("stage 59-agent");
		expect(r.out + r.err).not.toMatch(/RECOVERY CODE|\/setup\?token=/);
		// no panel
		expect(runSecond(["systemctl", "cat", "neo.service"]).status).not.toBe(0);
		expect(
			runSecond([
				"bash",
				"-c",
				"ls /etc/systemd/system/ | grep -E '^neo-(caddy|dns|drop|signin|cloudflared|flows)' || true",
			]).out.trim(),
		).toBe("");
		const env = runSecond(["cat", "/etc/neo/neo.env"]).out;
		expect(env).toContain("NEO_ROLE=worker");
		expect(env).not.toContain("NEO_FEATURES");
	});

	it("keeps the way in root's: the files, the drop-in, neo's shell and password", () => {
		const stat = (path: string) =>
			runSecond(["stat", "-c", "%a %U:%G", path]).out.trim();
		expect(stat("/etc/neo/ssh")).toBe("755 root:root");
		expect(stat("/etc/neo/ssh/agent.keys")).toBe("644 root:root");
		expect(stat("/etc/neo/ssh/terminal.keys")).toBe("644 root:root");
		expect(stat("/etc/ssh/sshd_config.d/40-neo-agent.conf")).toBe(
			"644 root:root",
		);
		expect(stat("/opt/neo/bin/neo-agent")).toBe("755 root:root");
		const keys = runSecond(["cat", "/etc/neo/ssh/agent.keys"]).out;
		expect(keys).toContain(`restrict,from="${box1Address}" ssh-ed25519 `);
		expect(runSecond(["getent", "passwd", "neo"]).out).toContain(":/bin/sh");
		expect(runSecond(["passwd", "-S", "neo"]).out.split(" ")[1]).toBe("L");
		// neo cannot write any of it, and a key it puts in its own home opens nothing
		for (const path of [
			"/etc/neo/ssh/agent.keys",
			"/etc/neo/ssh/terminal.keys",
			"/etc/neo/ssh",
			"/etc/ssh/sshd_config.d/40-neo-agent.conf",
		])
			expect(
				runSecond(["runuser", "-u", "neo", "--", "test", "-w", path]).status,
				path,
			).not.toBe(0);
		const own = runSecond([
			"bash",
			"-c",
			[
				"set -e",
				"rm -f /var/lib/neo/own /var/lib/neo/own.pub",
				"runuser -u neo -- ssh-keygen -q -t ed25519 -N '' -f /var/lib/neo/own",
				"runuser -u neo -- mkdir -p -m 700 /var/lib/neo/.ssh",
				"runuser -u neo -- sh -c 'cat /var/lib/neo/own.pub >> /var/lib/neo/.ssh/authorized_keys'",
				"ssh -n -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o IdentitiesOnly=yes -i /var/lib/neo/own neo@127.0.0.1 id",
			].join("; "),
		]);
		expect(own.status).not.toBe(0);
		expect(own.out).not.toContain("uid=");
	});

	it("box 1's agent key gets the agent and nothing else", () => {
		const hello = sshAs("agent", `neo@${workerAddress}`);
		expect(hello.status, hello.err).toBe(0);
		const first = hello.out.split("\n")[0];
		expect(JSON.parse(first)).toMatchObject({
			v: 1,
			role: "worker",
			release: version,
		});
		// another command is ignored: the forced command runs, `id` does not
		const other = sshAs("agent", `neo@${workerAddress}`, "id; echo PWNED");
		expect(other.out).not.toMatch(/uid=|PWNED/);
		expect(other.out.split("\n")[0]).toContain('"role":"worker"');
		// no terminal, no stream forward, no remote forward
		const tty = box1([
			"ssh",
			...SSH,
			"-tt",
			"-n",
			"-i",
			`${work}/agent`,
			`neo@${workerAddress}`,
			"tty",
		]);
		expect(tty.err + tty.out).not.toMatch(/\/dev\/pts/);
		const w = box1([
			"ssh",
			...SSH,
			"-n",
			"-i",
			`${work}/agent`,
			"-W",
			"127.0.0.1:22",
			`neo@${workerAddress}`,
		]);
		expect(w.out).not.toContain("SSH-2.0");
		const remote = box1([
			"ssh",
			...SSH,
			"-n",
			"-N",
			"-o",
			"ExitOnForwardFailure=yes",
			"-R",
			"19099:127.0.0.1:22",
			"-i",
			`${work}/agent`,
			`neo@${workerAddress}`,
		]);
		expect(remote.status).not.toBe(0);
		// the same key does not open the login user's shell
		const user = sshAs("agent", `user@${workerAddress}`, "id");
		expect(user.status).not.toBe(0);
		expect(user.out).not.toContain("uid=");
	});

	it("box 1's terminal key opens a shell as the login user and not the agent", () => {
		const shell = sshAs("terminal", `user@${workerAddress}`, "id -un");
		expect(shell.status, shell.err).toBe(0);
		expect(shell.out.trim()).toBe("user");
		const asNeo = sshAs("terminal", `neo@${workerAddress}`, "id");
		expect(asNeo.status).not.toBe(0);
		expect(asNeo.out).not.toContain("uid=");
	});

	it("refuses the agent key from another address", () => {
		// the private key is copied into the worker, and used from there (127.0.0.1 is not box 1's address)
		const key = box1(["cat", `${work}/agent`]).out;
		runSecond(["bash", "-c", `umask 077; cat > ${work}/agent-copy`], {
			input: key,
		});
		const r = runSecond([
			"ssh",
			...SSH,
			"-n",
			"-i",
			`${work}/agent-copy`,
			"neo@127.0.0.1",
		]);
		expect(r.status).not.toBe(0);
		expect(r.out).not.toContain('"role":"worker"');
		runSecond(["rm", "-f", `${work}/agent-copy`]);
	});

	it("installing again changes nothing and verifies", () => {
		const before = runSecond([
			"bash",
			"-c",
			"sha256sum /etc/neo/ssh/* /etc/ssh/sshd_config.d/40-neo-agent.conf /etc/neo/neo.env",
		]).out;
		const r = install(`${work}/a`);
		expect(r.status, r.out + r.err).toBe(0);
		expect(verified(r.out), r.out).toBe(true);
		expect(r.out).toContain("no change");
		const after = runSecond([
			"bash",
			"-c",
			"sha256sum /etc/neo/ssh/* /etc/ssh/sshd_config.d/40-neo-agent.conf /etc/neo/neo.env",
		]).out;
		expect(after).toBe(before);
	});

	it("a host with a role refuses the other role and installs nothing", () => {
		const r = install(`${work}/a`, "--role", "panel");
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("installed with the role worker");
		expect(runSecond(["systemctl", "cat", "neo.service"]).status).not.toBe(0);
	});

	it("keeps a packed copy of the release that matches its checksum", () => {
		const dir = "/opt/neo/packages";
		const name = `neo-${version}-linux-arm64.tar.gz`;
		const files = runSecond(["ls", dir]).out.trim().split("\n");
		expect(files).toEqual([name, `${name}.sha256`]);
		expect(
			runSecond(["stat", "-c", "%a %U:%G", `${dir}/${name}`]).out.trim(),
		).toBe("644 root:root");
		expect(
			runSecond(["bash", "-c", `cd ${dir} && sha256sum -c ${name}.sha256`])
				.status,
		).toBe(0);
		// the packed copy has the layout of the release tarball
		expect(
			runSecond(["bash", "-c", `tar -tzf ${dir}/${name} | head -n 3`]).out,
		).toContain("neo/");
	});

	it("updates to the next release with the flags the update derives, and keeps both packages", () => {
		const flags = runSecond([
			"bash",
			"-c",
			". /usr/local/lib/neo/update/lib.sh; update_flags",
		])
			.out.trim()
			.split("\n");
		expect(flags.slice(0, 5)).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--role",
			"worker",
		]);
		const r = install(`${work}/b`, ...flags.filter((f) => f !== "--yes"));
		expect(r.status, r.out + r.err).toBe(0);
		expect(verified(r.out), r.out).toBe(true);
		const hello = sshAs("agent", `neo@${workerAddress}`);
		expect(JSON.parse(hello.out.split("\n")[0]).release).toBe(version2);
		const files = runSecond(["ls", "/opt/neo/packages"]).out.trim().split("\n");
		expect(files).toHaveLength(4);
		expect(files).toContain(`neo-${version2}-linux-arm64.tar.gz`);
	});

	it("the uninstaller removes the way in and the packages and leaves sshd running", () => {
		const r = runSecond(["bash", "/opt/neo/uninstall.sh"], {
			timeoutMs: 300_000,
		});
		expect(r.status, r.out + r.err).toBe(0);
		for (const path of [
			"/etc/ssh/sshd_config.d/40-neo-agent.conf",
			"/etc/neo/ssh",
			"/opt/neo/bin/neo-agent",
			"/opt/neo/packages",
		])
			expect(runSecond(["test", "-e", path]).status, path).not.toBe(0);
		expect(runSecond(["getent", "passwd", "neo"]).out).toContain(
			"/usr/sbin/nologin",
		);
		expect(
			runSecond(["systemctl", "is-active", "--quiet", "ssh.service"]).status,
		).toBe(0);
		expect(runSecond(["sshd", "-t"]).status).toBe(0);
		const gone = sshAs("agent", `neo@${workerAddress}`);
		expect(gone.status).not.toBe(0);
		expect(gone.out).not.toContain('"role"');
	});
});

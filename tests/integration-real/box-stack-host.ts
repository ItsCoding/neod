import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { realBox } from "../../apps/server/src/stacks/box-test-support.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import { container, releaseTarball, root } from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// What the tests of stacks on a second box share: the second dev-target container installed as a worker, this test process
// as box 1 (the stack service, the jobs and the follower, over the real ssh transport), and the reads of the box.

const work = "/var/tmp/neo-box-stack";
export const MINUTES = 60_000;

/** A shell script on the box that has to work; its stdout. */
export function onBox(script: string, timeoutMs = 120_000): string {
	const r = runSecond(["bash", "-c", script], { timeoutMs });
	expect(r.status, `${script}\n${r.out}${r.err}`).toBe(0);
	return r.out.trim();
}

// The second container gets a machine id of its own after its systemd has started (`giveSecondOwnMachineId`), and journald
// goes on writing under the old one. Without `--merge`, `journalctl` reads only what is under the current id (and /run), so
// it shows nothing there.
export const JOURNAL = "journalctl --merge --no-pager -q";

/** How often the box's systemd says it started `unit`. */
export const unitStarts = (unit: string): string =>
	onBox(
		`${JOURNAL} -o cat UNIT=${unit} JOB_TYPE=start JOB_RESULT=done | wc -l`,
	);

/** What the box's journal holds about the unit, for the message of a failed count. */
export function unitEvidence(unit: string): string {
	const r = runSecond([
		"bash",
		"-c",
		`echo "machine-id $(cat /etc/machine-id)"; ls /var/log/journal /run/log/journal 2>&1; ${JOURNAL} -o verbose UNIT=${unit} | head -120; ${JOURNAL} -o short | grep -F '${unit.replace(/\.service$/, "")}' | tail -40`,
	]);
	return `${unit}:\n${r.out}${r.err}`;
}

export const until = async (
	condition: () => boolean,
	seen: () => string,
	timeoutMs = 3 * MINUTES,
): Promise<void> => {
	const end = Date.now() + timeoutMs;
	while (!condition() && Date.now() < end)
		await new Promise((resolve) => setTimeout(resolve, 100));
	expect(condition(), seen()).toBe(true);
};

export interface BoxStackHost {
	t: Awaited<ReturnType<typeof realBox>>;
	/**
	 * Kills every session of the agent (a unit is not one of them) and waits for the link to come back. The link has to be
	 * seen to leave "online": the state before the cut would pass for the state after it.
	 */
	cut(seen: () => string): Promise<void>;
	/** The installer of the box once more, as an update of the box runs it. */
	install(): Promise<void>;
	stop(): Promise<void>;
}

/** The second container as a worker with this server connected to it. */
export async function bootBoxStack(): Promise<BoxStackHost> {
	const tmp = mkdtempSync(join(tmpdir(), "neo-box-stack-"));
	mkdirSync(join(tmp, "release"));
	execFileSync("tar", ["-xzf", releaseTarball(), "-C", join(tmp, "release")]);
	const release = readFileSync(join(tmp, "release/neo/VERSION"), "utf8").trim();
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
	const install = () => {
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
		// the installer pins the key to box 1's address; box 1 is this process, which comes in from another one
		onBox(
			`printf 'restrict %s neo-agent\\n' '${publicKey}' >/etc/neo/ssh/agent.keys`,
		);
	};
	install();
	execFileSync(
		"bash",
		[join(root, "install/dev-target/seed-images.sh"), SECOND_NAME, "busybox"],
		{ stdio: "inherit", timeout: 10 * MINUTES },
	);

	const transport = sshTransport({
		address: "127.0.0.1",
		port: Number(SECOND_SSH_PORT),
		hostKey: onBox("cat /etc/ssh/ssh_host_ed25519_key.pub")
			.split(" ")
			.slice(0, 2)
			.join(" "),
		privateKey: readFileSync(join(tmp, "agent"), "utf8"),
		tmpDir: tmp,
	});
	const t = await realBox({
		transport,
		release,
		address: addressOf(SECOND_NAME),
		projects: "/srv/stacks",
		composeConfig: createRealDocker({ tmpDir: tmp }).compose.config,
	});
	const online = (seen: () => string) =>
		until(() => t.connection.state.link === "online", seen);
	await online(
		() => `${t.connection.state.link}: ${t.connection.state.reason ?? ""}`,
	);

	return {
		t,
		async cut(seen) {
			let left = false;
			const off = t.connection.onState((state) => {
				if (state.link !== "online") left = true;
			});
			// no shell, whose line `pkill -f` would match
			const killed = runSecond(["pkill", "-f", "dist/agent/main.js"]);
			expect(killed.status, `no session to cut: ${killed.err}`).toBe(0);
			await until(
				() => left,
				() => `the link stayed ${t.connection.state.link}\n${seen()}`,
			);
			off();
			await online(seen);
		},
		async install() {
			install();
			await online(() => `the link is ${t.connection.state.link}`);
		},
		async stop() {
			await t.stopServer();
			await t.connection.stop();
			await transport.dispose();
			stopSecond();
			rmSync(tmp, { recursive: true, force: true });
		},
	};
}

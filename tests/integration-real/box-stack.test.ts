import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	APP_BUSY_TEXT,
	IMAGES_BUSY_TEXT,
} from "../../apps/server/src/agent/stack-locks.js";
import {
	boxInput,
	realBox,
} from "../../apps/server/src/stacks/box-test-support.js";
import { opId } from "../../apps/server/src/stacks/test-support.js";
import { sshTransport } from "../../packages/host/src/box/transport.js";
import { createRealDocker } from "../../packages/host/src/real/docker.js";
import { container, releaseTarball, root, skipRealHost } from "./helpers.js";
import {
	addressOf,
	runSecond,
	SECOND_NAME,
	SECOND_SSH_PORT,
	startSecond,
	stopSecond,
} from "./second-target.js";

// A stack on a second box, on real hosts: the second dev-target container is installed as a worker, and this test process is
// box 1 (the stack service, the deploy job and the follower, over the real ssh transport). The deploy runs as a systemd unit
// there while the ssh connection is killed and box 1 is restarted, settles once, and the main dev target (standing in for a
// computer on the LAN) reaches the app on the box's address. Compose reads the file on this side with the local CLI (`config`
// only: nothing is started here).

const work = "/var/tmp/neo-box-stack";
const MINUTES = 60_000;
const SECRET = "neo-real-box-secret-1";
const PORT = 18080;
// slow to become healthy, so that the connection can be cut while `up --wait` runs
const COMPOSE = `services:
  web:
    image: busybox:1.37
    command: sh -c "echo neo-box-hello >/tmp/index.html; sleep 45; touch /tmp/ready; exec httpd -f -p 8000 -h /tmp"
    healthcheck:
      test: ["CMD", "test", "-f", "/tmp/ready"]
      interval: 1s
      retries: 90
`;

/** A shell script on the box that has to work; its stdout. */
function onBox(script: string, timeoutMs = 120_000): string {
	const r = runSecond(["bash", "-c", script], { timeoutMs });
	expect(r.status, `${script}\n${r.out}${r.err}`).toBe(0);
	return r.out.trim();
}

// The second container gets a machine id of its own after its systemd has started (`giveSecondOwnMachineId`), and journald
// goes on writing under the old one. Without `--merge`, `journalctl` reads only what is under the current id (and /run), so
// it shows nothing there.
const JOURNAL = "journalctl --merge --no-pager -q";

/** How often the box's systemd says it started `unit`. */
const unitStarts = (unit: string): string =>
	onBox(
		`${JOURNAL} -o cat UNIT=${unit} JOB_TYPE=start JOB_RESULT=done | wc -l`,
	);

/** What the box's journal holds about the unit, for the message of a failed count. */
function unitEvidence(unit: string): string {
	const r = runSecond([
		"bash",
		"-c",
		`echo "machine-id $(cat /etc/machine-id)"; ls /var/log/journal /run/log/journal 2>&1; ${JOURNAL} -o verbose UNIT=${unit} | head -120; ${JOURNAL} -o short | grep -F '${unit.replace(/\.service$/, "")}' | tail -40`,
	]);
	return `${unit}:\n${r.out}${r.err}`;
}

const until = async (
	condition: () => boolean,
	seen: () => string,
	timeoutMs = 3 * MINUTES,
): Promise<void> => {
	const end = Date.now() + timeoutMs;
	while (!condition() && Date.now() < end)
		await new Promise((resolve) => setTimeout(resolve, 100));
	expect(condition(), seen()).toBe(true);
};

describe.skipIf(skipRealHost)("a stack on a second box", () => {
	let tmp = "";
	let t: Awaited<ReturnType<typeof realBox>>;
	let transport: ReturnType<typeof sshTransport>;

	beforeAll(async () => {
		tmp = mkdtempSync(join(tmpdir(), "neo-box-stack-"));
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
		// the installer pins the key to box 1's address; box 1 is this process, which comes in from another one
		onBox(
			`printf 'restrict %s neo-agent\\n' '${publicKey}' >/etc/neo/ssh/agent.keys`,
		);
		execFileSync(
			"bash",
			[join(root, "install/dev-target/seed-images.sh"), SECOND_NAME, "busybox"],
			{ stdio: "inherit", timeout: 10 * MINUTES },
		);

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
		t = await realBox({
			transport,
			release,
			address: addressOf(SECOND_NAME),
			projects: "/srv/stacks",
			composeConfig: createRealDocker({ tmpDir: tmp }).compose.config,
		});
		await until(
			() => t.connection.state.link === "online",
			() => `${t.connection.state.link}: ${t.connection.state.reason ?? ""}`,
		);
	}, 45 * MINUTES);

	afterAll(async () => {
		await t?.stopServer();
		await t?.connection.stop();
		await transport?.dispose();
		stopSecond();
		if (tmp) rmSync(tmp, { recursive: true, force: true });
	}, 5 * MINUTES);

	it(
		"deploys through a killed connection and a restart of box 1, settles once and is reachable",
		async () => {
			await t.h.service.create(
				boxInput("neo-web", {
					compose: COMPOSE,
					env: [{ key: "TOKEN", value: SECRET, kind: "secret" }],
				}),
			);
			const stack = t.h.service.store.byName("neo-web");
			if (!stack) throw new Error("no stack");
			t.h.service.store.update(
				stack.id,
				{ direct: { service: "web", containerPort: 8000, hostPort: PORT } },
				t.h.now.value,
			);
			const started = await t.h.service.deploy({
				name: "neo-web" as never,
				opId: opId(),
				acknowledge: [],
			});
			const revision = () => t.h.service.store.revision(stack.id, started.rev);
			const job = () => t.h.jobs.get(started.jobId);
			const at = () =>
				job()?.steps.find((s) => s.state === "running")?.label ?? "";
			const seen = () =>
				`${revision()?.result} ${revision()?.note ?? ""} ${job()?.message ?? ""} ${at()}\n${t.h.jobs.logLines(started.jobId, 0, 200, true).lines.join("\n")}`;
			// every session of the agent (the unit of the apply is not one of them); no shell, whose line `pkill -f` would match.
			// The link has to be seen to leave "online": the state before the cut would pass for the state after it.
			const cut = async () => {
				let left = false;
				const off = t.connection.onState((state) => {
					if (state.link !== "online") left = true;
				});
				const killed = runSecond(["pkill", "-f", "dist/agent/main.js"]);
				expect(killed.status, `no session to cut: ${killed.err}`).toBe(0);
				await until(
					() => left,
					() => `the link stayed ${t.connection.state.link}\n${seen()}`,
				);
				off();
				await until(() => t.connection.state.link === "online", seen);
			};

			await until(
				() => t.h.jobs.row(started.jobId)?.remote === "pending",
				seen,
			);
			await until(
				() => ["Pull images", "Start", "Verify"].includes(at()),
				seen,
			);
			// the unit holds the app and the images with `flock`: the agent's sessions touch neither meanwhile
			const running = () =>
				onBox(
					`docker ps -q --no-trunc --filter label=dev.neo.stack=${stack.id}`,
				);
			await until(() => running() !== "", seen);
			const far = t.h.host.dockers.on(stack.box as never);
			await expect(
				far.containerAction(running(), "stop"),
			).rejects.toMatchObject({ code: "CONFLICT", message: APP_BUSY_TEXT });
			await expect(far.pruneImages({ all: false })).rejects.toMatchObject({
				code: "CONFLICT",
				message: IMAGES_BUSY_TEXT,
			});
			await cut();
			await until(() => ["Start", "Verify"].includes(at()), seen);
			await cut();
			await t.restart();
			await until(() => revision()?.result !== "running", seen, 5 * MINUTES);

			expect(revision()?.result, seen()).toBe("succeeded");
			await until(() => job()?.state === "succeeded", seen);
			// the unit of the deploy was started once (a second `up` would leave one container just the same)
			const unit = `neo-job-${started.jobId}.service`;
			expect(unitStarts(unit), unitEvidence(unit)).toBe("1");
			// one container, made once
			expect(
				onBox(
					`docker ps -a --filter label=dev.neo.stack=${stack.id} --format '{{.State}}'`,
				),
			).toBe("running");
			expect(
				execFileSync(
					"docker",
					[
						"exec",
						container,
						"curl",
						"-fsS",
						"--max-time",
						"20",
						`http://${addressOf(SECOND_NAME)}:${PORT}/`,
					],
					{ encoding: "utf8" },
				).trim(),
			).toBe("neo-box-hello");
			expect(
				onBox(`stat -c '%a %U' /var/lib/neo/stacks/${stack.id}/secrets.env`),
			).toBe("600 neo");
			expect(
				onBox("find /var/lib/neo/jobs -name input.json | wc -l").trim(),
			).toBe("0");
			expect(seen()).not.toContain(SECRET);
			// the same read found the unit's start above, so a "0" here is not a journal that shows nothing
			expect(onBox(`${JOURNAL} | grep -c '${SECRET}' || true`)).toBe("0");
		},
		15 * MINUTES,
	);
});

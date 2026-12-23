import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { realDockerFixture } from "../../../../tests/integration-real/docker-fixture.js";
import {
	cleanupInnerDocker,
	dockerExec,
	dockerSpawn,
	ensureDockerHost,
	innerDocker,
	stopInnerFollowers,
	TEST_IMAGES,
} from "../../../../tests/integration-real/docker-host.js";
import {
	container,
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import { runDockerContract } from "../contract/docker.contract.js";
import type { DockerEvent } from "../ports.js";
import { createRealDocker } from "./docker.js";

// The real Docker driver against the dev target: its docker calls run inside the container as `neo` with the
// environment the driver asks for (tests/integration-real/docker-host.ts). The contract suite is the one the mock passes.

const MINUTES = 60_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
// htpasswd -nbB neo-t neo-t-pass (a test credential for a registry that only exists during the run)
const HTPASSWD =
	"neo-t:$2y$05$mFaHxCwHP.8ts55iloK9lOwFMdWAjMo44YJnayZynulirQVoxNwR6\n";
const AUTH_DIR = "/var/tmp/neo-t-auth";
const AUTH_REGISTRY = "neo-t-registry-auth";
const AUTH_REF = "localhost:5001/neo-test/web:1";

describe.skipIf(skipRealHost)("docker driver on a real host", () => {
	beforeAll(() => {
		ensureDockerHost();
		cleanupInnerDocker({ registries: true });
	}, 45 * MINUTES);
	afterAll(() => {
		stopInnerFollowers();
		run(["rm", "-rf", AUTH_DIR]);
		run(["docker", "rmi", AUTH_REF]);
		cleanupInnerDocker({ registries: true });
	}, 10 * MINUTES);

	runDockerContract("real", () => realDockerFixture(), [
		"core",
		"compose",
		"images",
		"build",
		"volumes",
		"networks",
		"logs",
		"exec",
	]);

	test("info describes the dev target", async () => {
		const info = await createRealDocker({ exec: dockerExec }).info();
		expect(info).toMatchObject({
			available: true,
			firewallBackend: "iptables",
			rootDir: "/var/lib/docker",
		});
		expect(info.serverVersion).toMatch(/^\d+\.\d+/);
		expect(info.storageDriver.length).toBeGreaterThan(0);
	});

	test(
		"pull with registry credentials leaves no auth in /var/lib/neo/docker",
		async () => {
			// a registry that wants a login, with busybox pushed into it by root through a throw-away client config
			const local = mkdtempSync(join(tmpdir(), "neo-t-auth-"));
			try {
				writeFileSync(join(local, "htpasswd"), HTPASSWD);
				run(["rm", "-rf", AUTH_DIR]);
				run(["mkdir", "-p", `${AUTH_DIR}/cfg`]);
				execFileSync("docker", [
					"cp",
					join(local, "htpasswd"),
					`${container}:${AUTH_DIR}/htpasswd`,
				]);
			} finally {
				rmSync(local, { recursive: true, force: true });
			}
			run(["docker", "rm", "-f", AUTH_REGISTRY]);
			innerDocker([
				"run",
				"-d",
				"--name",
				AUTH_REGISTRY,
				"--publish",
				"127.0.0.1:5001:5000",
				"-v",
				`${AUTH_DIR}:/auth:ro`,
				"-e",
				"REGISTRY_AUTH=htpasswd",
				"-e",
				"REGISTRY_AUTH_HTPASSWD_REALM=neo-t",
				"-e",
				"REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd",
				"--tmpfs",
				"/var/lib/registry",
				TEST_IMAGES.registry?.tag ?? "registry:3",
			]);
			for (let i = 0; i < 60; i++) {
				const r = run([
					"curl",
					"-s",
					"-o",
					"/dev/null",
					"-w",
					"%{http_code}",
					"http://localhost:5001/v2/",
				]);
				if (r.out.trim() === "401") break;
				await sleep(1000);
			}
			execFileSync(
				"docker",
				[
					"exec",
					"-i",
					container,
					"docker",
					"--config",
					`${AUTH_DIR}/cfg`,
					"login",
					"localhost:5001",
					"-u",
					"neo-t",
					"--password-stdin",
				],
				{ input: "neo-t-pass", stdio: ["pipe", "pipe", "pipe"] },
			);
			const busybox = TEST_IMAGES.busybox?.tag ?? "busybox:1.37";
			innerDocker(["tag", busybox, AUTH_REF]);
			innerDocker(["--config", `${AUTH_DIR}/cfg`, "push", AUTH_REF]);
			innerDocker(["rmi", AUTH_REF]);

			const before = readdirSync(tmpdir()).filter((n) =>
				n.startsWith("neo-docker-"),
			);
			const driver = createRealDocker({
				exec: dockerExec,
				spawn: dockerSpawn,
				tmpDir: tmpdir(),
			});
			await expect(driver.pullImage(AUTH_REF, {})).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			const lines: string[] = [];
			const { digest } = await driver.pullImage(AUTH_REF, {
				auth: {
					host: "localhost:5001",
					username: "neo-t",
					password: "neo-t-pass",
				},
				onLine: (l) => lines.push(l),
			});
			expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
			expect(
				(await driver.images()).some((i) => i.repoTags.includes(AUTH_REF)),
			).toBe(true);
			// no `auths` in the config directory of the server, and no per-call directory left on either side
			// Status 1 and no message is grep having looked and found nothing; 2 would be grep not having looked. A target without
			// an install may have no such directory, and then nothing can have landed in it: that is the `else`.
			const found = run(
				[
					"bash",
					"-c",
					"if [ -e /var/lib/neo/docker ]; then grep -rl auths /var/lib/neo/docker; else exit 1; fi",
				],
				"neo",
			);
			expect(found).toEqual({ status: 1, out: "", err: "" });
			expect(
				readdirSync(tmpdir()).filter((n) => n.startsWith("neo-docker-")),
			).toEqual(before);
			expect(
				run([
					"bash",
					"-c",
					"ls -d /tmp/neo-docker-* /var/folders/*/*/T/neo-docker-* 2>/dev/null; true",
				]).out.trim(),
			).toBe("");
			expect(lines.join("\n")).not.toContain("neo-t-pass");
		},
		10 * MINUTES,
	);

	test(
		"events resync after systemctl restart docker",
		async () => {
			const driver = createRealDocker({ exec: dockerExec, spawn: dockerSpawn });
			const events: DockerEvent[] = [];
			const off = driver.watch((e) => events.push(e));
			try {
				await sleep(2500); // the first stream is up
				expect(events.some((e) => e.type === "resync")).toBe(false);
				const restart = run(["systemctl", "restart", "docker"]);
				expect(restart.status, restart.err).toBe(0);
				const deadline = Date.now() + 90_000;
				while (
					!events.some((e) => e.type === "resync") &&
					Date.now() < deadline
				)
					await sleep(500);
				expect(events.some((e) => e.type === "resync")).toBe(true);
				// and the new stream carries real events again
				const before = events.length;
				innerDocker([
					"volume",
					"create",
					"--label",
					"neo.test=1",
					"neo-t-resync",
				]);
				const later = Date.now() + 30_000;
				while (events.length === before && Date.now() < later) await sleep(250);
				expect(events.slice(before).some((e) => e.type === "volume")).toBe(
					true,
				);
			} finally {
				off();
				stopInnerFollowers();
			}
		},
		5 * MINUTES,
	);
});

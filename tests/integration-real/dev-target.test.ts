import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ensureDockerHost, TEST_IMAGES } from "./docker-host.js";
import { seedImages } from "./docker-install.js";
import { ok, root, run, skipRealHost, sshPort } from "./helpers.js";

const SSH_KEY = fileURLToPath(
	new URL("../../install/dev-target/.state/id_ed25519", import.meta.url),
);

describe.skipIf(skipRealHost)("real-host dev target", () => {
	it("runs Debian 13", () => {
		expect(ok(["cat", "/etc/os-release"])).toContain('VERSION_ID="13"');
	});

	it("runs systemd as PID 1 and reaches a usable state", () => {
		expect(ok(["cat", "/proc/1/comm"]).trim()).toBe("systemd");
		const state = ok([
			"sh",
			"-c",
			"systemctl is-system-running || true",
		]).trim();
		expect(["running", "degraded"]).toContain(state);
	});

	it("has sshd active", () => {
		expect(ok(["systemctl", "is-active", "ssh"]).trim()).toBe("active");
	});

	it("has tmux usable as the login user user", () => {
		expect(ok(["tmux", "-V"], "user")).toMatch(/^tmux /);
	});

	it("down removes the container's anonymous volumes", () => {
		// A throwaway container (created, never started) with one anonymous volume; the real dev target is not touched.
		const name = "neo-dev-voltest";
		const docker = (args: string[]) =>
			execFileSync("docker", args, {
				encoding: "utf8",
				timeout: 60_000,
			}).trim();
		const volumes = () => docker(["volume", "ls", "-q"]).split("\n");
		const remove = () => {
			try {
				docker(["rm", "-f", "-v", name]);
			} catch {
				// not there
			}
		};
		remove(); // leftovers of an aborted run
		try {
			docker([
				"create",
				"--name",
				name,
				"-v",
				"/neo-voltest",
				"alpine:latest",
				"true",
			]);
			const volume = docker([
				"inspect",
				"-f",
				"{{range .Mounts}}{{.Name}}{{end}}",
				name,
			]);
			expect(volume).not.toBe("");
			expect(volumes()).toContain(volume);
			execFileSync("bash", ["install/dev-target/down.sh"], {
				cwd: root,
				env: { ...process.env, NEO_DEV_TARGET_NAME: name },
				encoding: "utf8",
			});
			expect(volumes()).not.toContain(volume);
		} finally {
			remove();
		}
	});

	// 3.T: the Docker inside the target writes to anonymous volumes. On the container's own overlay file system dockerd
	// would fall back to the vfs driver, which copies every layer in full and fills the Docker VM disk.
	it("the inner docker data root is a volume, not the overlay", () => {
		for (const dir of ["/var/lib/docker", "/var/lib/containerd"]) {
			const fstype = ok(["findmnt", "-no", "FSTYPE", dir]).trim();
			expect(fstype, dir).not.toBe("");
			expect(fstype, dir).not.toBe("overlay");
		}
	});

	it(
		"down removes the inner docker volumes too",
		() => {
			// A second target, named for this test: its two anonymous volumes (/var/lib/docker, /var/lib/containerd) must be
			// gone after down, and nothing else may have appeared on the Mac's Docker.
			const name = "neo-dev-voltest2";
			const env = {
				...process.env,
				NEO_DEV_TARGET_NAME: name,
				NEO_DEV_TARGET_SSH_PORT: "2279",
			};
			const docker = (args: string[]) =>
				execFileSync("docker", args, {
					encoding: "utf8",
					timeout: 120_000,
				}).trim();
			const volumes = () =>
				docker(["volume", "ls", "-q"]).split("\n").filter(Boolean);
			const before = volumes();
			try {
				execFileSync("bash", ["install/dev-target/up.sh"], {
					cwd: root,
					env,
					encoding: "utf8",
					timeout: 600_000,
					stdio: ["ignore", "pipe", "pipe"],
				});
				const mounted = docker([
					"inspect",
					"-f",
					"{{range .Mounts}}{{.Destination}} {{.Name}}\n{{end}}",
					name,
				]);
				expect(mounted).toContain("/var/lib/docker ");
				expect(mounted).toContain("/var/lib/containerd ");
				expect(volumes().length).toBeGreaterThanOrEqual(before.length + 2);
			} finally {
				execFileSync("bash", ["install/dev-target/down.sh"], {
					cwd: root,
					env,
					encoding: "utf8",
					timeout: 120_000,
				});
			}
			expect(volumes().sort()).toEqual(before.sort());
		},
		15 * 60_000,
	);

	it(
		"seeding twice loads nothing the second time",
		() => {
			ensureDockerHost();
			// take one image away, so the first call has something to load
			run(["docker", "rmi", TEST_IMAGES.busybox?.tag ?? "busybox:1.37"]);
			const first = seedImages();
			expect(first).toContain("busybox: loaded");
			const second = seedImages();
			expect(second).not.toContain("loaded");
			for (const short of Object.keys(TEST_IMAGES))
				expect(second).toContain(`${short}: cached`);
		},
		30 * 60_000,
	);

	it("accepts key-based ssh as user from the host", () => {
		expect(
			execFileSync(
				"ssh",
				[
					"-i",
					SSH_KEY,
					"-p",
					sshPort,
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=no",
					"-o",
					"UserKnownHostsFile=/dev/null",
					"-o",
					"LogLevel=ERROR",
					"user@127.0.0.1",
					"true",
				],
				{ encoding: "utf8", timeout: 240_000 },
			),
		).toBe("");
	});
});

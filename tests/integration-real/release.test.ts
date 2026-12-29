import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, releaseTarball, root, skipRealHost } from "./helpers.js";

const nodeVersion = "26.15.0";
const nodeTar = `node-v${nodeVersion}-linux-arm64.tar.xz`;
const check =
	'const Database = require("better-sqlite3"); new Database(":memory:").close(); require("@node-rs/argon2"); import("@neo/shared").then(() => import("@neo/host")).then(() => console.log("native modules and workspace packages load"));';

// node-pty belongs to @neo/host, so it resolves from there (pnpm does not hoist it into app/node_modules).
const ptyCheck =
	'const pty = require("node:module").createRequire(require("node:fs").realpathSync("node_modules/@neo/host") + "/package.json")("@lydell/node-pty"); let out = ""; const p = pty.spawn("/bin/sh", ["-c", "echo pty-$((6*7))"], { name: "xterm", cols: 80, rows: 24 }); p.onData((d) => { out += d; }); p.onExit(() => console.log(out.includes("pty-42") ? "pty ok" : "pty output: " + out));';

describe.skipIf(skipRealHost)("release tarball (arm64)", () => {
	let tarball = "";
	let work = "";
	const remote = `/var/tmp/neo-release-test-${process.pid}`;

	beforeAll(() => {
		tarball = releaseTarball();
		work = mkdtempSync(join(tmpdir(), "neo-release-test-"));
		execFileSync("tar", ["-xzf", tarball, "-C", work]);
		const nodeDir = join(work, "nodebin");
		mkdirSync(nodeDir);
		execFileSync("tar", [
			"-xJf",
			join(work, "neo", "node", nodeTar),
			"-C",
			nodeDir,
			"--strip-components=1",
		]);
		execFileSync("docker", ["exec", container, "mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
	}, 60 * 60_000);

	afterAll(() => {
		if (work) rmSync(work, { recursive: true, force: true });
		execFileSync("docker", ["exec", container, "rm", "-rf", remote], {
			stdio: "ignore",
		});
	});

	it("app/dist/main.js exists in the tarball", () => {
		expect(existsSync(join(work, "neo", "app", "dist", "main.js"))).toBe(true);
	});

	it("the app templates ship next to dist, with their own tests and without node_modules or dist", () => {
		const templates = join(work, "neo", "app", "templates");
		for (const id of ["static", "fullstack", "api", "blank"])
			expect(existsSync(join(templates, id, "package-lock.json")), id).toBe(
				true,
			);
		expect(
			existsSync(join(templates, "fullstack", "server", "app.test.ts")),
		).toBe(true);
		for (const entry of readdirSync(templates, { recursive: true }))
			expect(String(entry).split("/")).not.toContain("node_modules");
		expect(existsSync(join(templates, "static", "dist"))).toBe(false);
	});

	it("the bundled node loads better-sqlite3, @node-rs/argon2 and the workspace packages", () => {
		const out = execFileSync(
			"docker",
			[
				"exec",
				"-w",
				`${remote}/neo/app`,
				container,
				`${remote}/nodebin/bin/node`,
				"-e",
				check,
			],
			{ encoding: "utf8" },
		);
		expect(out).toContain("native modules and workspace packages load");
	});

	it("the tarball has spike/run-local.sh and the new stages", () => {
		const neo = join(work, "neo");
		for (const path of [
			"spike/run-local.sh",
			"spike/lib.sh",
			"spike/00-setup.sh",
			"install/stages/65-virtualization.sh",
			"install/stages/66-jobs.sh",
			"install/stages/70-network.sh",
			"install/polkit/50-neo-jobs.rules",
			"app/dist/jobs/entry.js",
		])
			expect(existsSync(join(neo, path)), path).toBe(true);
	});

	it("the tarball has caddy, the helper bundle, stages 62/67/68/75/76, the new units and the NUC tools (2c.NUC)", () => {
		const neo = join(work, "neo");
		for (const path of [
			"caddy/caddy",
			"app/dist/helper/main.js",
			"app/dist/power/main.js",
			"app/dist/agent/main.js",
			"app/dist/power/button.js",
			"install/stages/61-power.sh",
			"install/units/neo-power.service",
			"install/power/neo-power.conf",
			"install/stages/62-tailscale.sh",
			"install/stages/67-helper.sh",
			"install/stages/68-nas.sh",
			"install/stages/75-gateway.sh",
			"install/stages/76-dns.sh",
			"install/units/neo-helper.socket",
			"install/units/neo-helper.service",
			"install/stages/73-files.sh",
			"install/units/neo-files-host.socket",
			"install/units/neo-files-host@.service",
			"install/units/neo-files-roots.socket",
			"install/units/neo-files-roots@.service",
			"app/dist/files/helper-main.js",
			"app/dist/files/vm-helper.js",
			"install/units/neo-caddy.service",
			"install/units/neo-dns-ts.service",
			"install/units/neo-dns-lan.service",
			"install/polkit/51-neo-gateway.rules",
			"install/net/check-nm-profile.sh",
			"install/tools/virtio-win-crosscheck.sh",
			"install/virtio-win.sha256",
			"install/uninstall.sh",
			"install/verify.sh",
		])
			expect(existsSync(join(neo, path)), path).toBe(true);
		// Every shell script of the release parses.
		for (const script of readdirSync(join(neo, "install"), {
			recursive: true,
			encoding: "utf8",
		}).filter((name) => name.endsWith(".sh"))) {
			const r = spawnSync("bash", ["-n", join(neo, "install", script)], {
				encoding: "utf8",
			});
			expect(r.status, `${script}: ${r.stderr}`).toBe(0);
		}
		// The dev target's own files stay out; the probes are shipped on their own under spike/.
		expect(existsSync(join(neo, "install", "dev-target"))).toBe(false);
		expect(readFileSync(join(neo, "spike", "run-local.sh"), "utf8")).toContain(
			"/var/tmp/neo-spike",
		);
	});

	it("the tarball has caddy with the cloudflare dns module, built for this arch", () => {
		expect(existsSync(join(work, "neo", "caddy", "caddy"))).toBe(true);
		const out = execFileSync(
			"docker",
			["exec", container, `${remote}/neo/caddy/caddy`, "list-modules"],
			{ encoding: "utf8" },
		);
		expect(out).toContain("dns.providers.cloudflare");
		expect(out).toContain("http.handlers.reverse_proxy");
		expect(out).toContain("tls.issuance.acme");
		for (const path of [
			"install/stages/75-gateway.sh",
			"install/units/neo-caddy.service",
			"install/caddy/bootstrap.json",
			"install/polkit/51-neo-gateway.rules",
		])
			expect(existsSync(join(work, "neo", path)), path).toBe(true);
	});

	it("the tarball has stages 72 and 77, the docker and cloudflared units and the cloudflared line in 51-neo-gateway.rules (3.N)", () => {
		const neo = join(work, "neo");
		for (const path of [
			"install/stages/72-docker.sh",
			"install/stages/77-cloudflared.sh",
			"install/units/neo-docker-firewall.service",
			"install/units/neo-cloudflared.service",
			"install/docker/neo-docker-firewall.sh",
			"install/docker/neo-docker-store.sh",
			"install/docker/merge-daemon-json.mjs",
			"install/docker/daemon.neo.json",
			"install/docker/docker-apt-key.sha256",
			"install/restic.image",
			"app/dist/jobs/entry.js",
		])
			expect(existsSync(join(neo, path)), path).toBe(true);
		// neo may restart exactly the units of the polkit rule: cloudflared is one of them, the Docker firewall is not.
		const rule = readFileSync(
			join(neo, "install", "polkit", "51-neo-gateway.rules"),
			"utf8",
		);
		expect(rule).toContain("neo-cloudflared.service");
		expect(rule).not.toContain("neo-docker-firewall");
		// Every Docker job kind is in the bundle the job runner starts.
		const kinds = readdirSync(join(neo, "app", "dist", "jobs", "kinds"), {
			encoding: "utf8",
		})
			.filter((name) => name.endsWith(".js"))
			.map((name) =>
				readFileSync(join(neo, "app", "dist", "jobs", "kinds", name), "utf8"),
			)
			.join("\n");
		for (const kind of [
			"stack.deploy",
			"stack.action",
			"stack.delete",
			"image.pull",
			"image.update",
			"volume.backup",
			"volume.restore",
			"backup.maintain",
		])
			expect(kinds, kind).toContain(`"${kind}"`);
		// The installer's default features include Docker and the Desktop view.
		expect(
			readFileSync(join(neo, "install", "stages", "20-user-dirs.sh"), "utf8"),
		).toMatch(
			/^NEO_ALL_FEATURES=.*,docker,docker\.git,docker\.tunnel,docker\.nas,docker\.backups,desktop,desktop\.services(,[a-z.-]+)*$/m,
		);
	});

	it("the tarball has the pinned cloudflared .deb of this arch, its checksum file, the unit and stage 77", () => {
		for (const path of [
			"install/stages/77-cloudflared.sh",
			"install/units/neo-cloudflared.service",
			"install/logrotate/neo-cloudflared",
			"install/cloudflared.sha256",
			"cloudflared/cloudflared-linux-arm64.deb",
		])
			expect(existsSync(join(work, "neo", path)), path).toBe(true);
		const pinned = readFileSync(
			join(work, "neo", "install", "cloudflared.sha256"),
			"utf8",
		)
			.split("\n")
			.find((l) => l.endsWith(" cloudflared-linux-arm64.deb"))
			?.split(/\s+/)[0];
		const actual = createHash("sha256")
			.update(
				readFileSync(
					join(work, "neo", "cloudflared", "cloudflared-linux-arm64.deb"),
				),
			)
			.digest("hex");
		expect(actual).toBe(pinned);
	});

	it("the pruned release has the node-pty binary of its own arch only", () => {
		const files = execFileSync("tar", ["-tzf", tarball], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		})
			.split("\n")
			.filter((f) => f.endsWith("/pty.node"));
		expect(files).toHaveLength(1);
		expect(files[0]).toContain("/@lydell/node-pty-linux-arm64/pty.node");
	});

	it("the bundled node loads @lydell/node-pty from @neo/host and runs a command under a pty", () => {
		const out = execFileSync(
			"docker",
			[
				"exec",
				"-w",
				`${remote}/neo/app`,
				container,
				`${remote}/nodebin/bin/node`,
				"-e",
				ptyCheck,
			],
			{ encoding: "utf8" },
		);
		expect(out).toContain("pty ok");
	});

	it(
		"verify-tarball.sh passes on the arm64 tarball",
		() => {
			execFileSync("bash", ["install/release/verify-tarball.sh", tarball], {
				cwd: root,
				env: { ...process.env, NEO_VERIFY_CONTAINER: container },
				stdio: "inherit",
			});
		},
		10 * 60_000,
	);

	// Opt-in (NEO_RELEASE_FOREIGN=1): builds the amd64 release and verifies it from this arm64 host: the native files
	// (argon2, better-sqlite3, node-pty) by name and ELF machine, and loaded under emulation (--run-foreign).
	// build.sh leaves a SHA256SUMS with the amd64 line only, so the arm64 line is put back afterwards.
	it.skipIf(process.env.NEO_RELEASE_FOREIGN !== "1")(
		"the amd64 release has its native files and loads node-pty under emulation",
		() => {
			const sums = join(root, "dist-release", "SHA256SUMS");
			const armLine = readFileSync(sums, "utf8")
				.split("\n")
				.filter((l) => l.endsWith(basename(tarball)));
			try {
				execFileSync("bash", ["install/release/build.sh"], {
					cwd: root,
					env: { ...process.env, NEO_RELEASE_ARCH: "amd64" },
					stdio: "inherit",
				});
				const amd64 = tarball.replace("-linux-arm64.", "-linux-amd64.");
				execFileSync(
					"bash",
					["install/release/verify-tarball.sh", "--run-foreign", amd64],
					{ cwd: root, stdio: "inherit" },
				);
			} finally {
				appendFileSync(sums, `${armLine.join("\n")}\n`);
			}
		},
		60 * 60_000,
	);

	// Opt-in (NEO_RELEASE_DETERMINISM=1): two cold builds (no Docker cache) must give the same bytes.
	// Keep it last: it overwrites the tarball the tests above use.
	it.skipIf(process.env.NEO_RELEASE_DETERMINISM !== "1")(
		"a cold rebuild gives the same tarball bytes",
		() => {
			const build = () => {
				execFileSync("bash", ["install/release/build.sh"], {
					cwd: root,
					env: {
						...process.env,
						NEO_RELEASE_ARCH: "arm64",
						NEO_RELEASE_NO_CACHE: "1",
					},
					stdio: "inherit",
				});
				return createHash("sha256").update(readFileSync(tarball)).digest("hex");
			};
			expect(build()).toBe(build());
		},
		4 * 60 * 60_000,
	);
});

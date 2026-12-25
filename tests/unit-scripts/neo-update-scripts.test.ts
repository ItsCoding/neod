import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	calls,
	dirOfScripts,
	env,
	KEY_ID,
	NEW,
	OLD,
	p,
	RUN,
	releases,
	setup,
	sh,
	staged,
	status,
	teardown,
} from "./neo-update-harness.js";

// install/update/{lib,run,rollback}.sh: the commands of the transient unit `neo-update` that neo-helper starts. They run here
// against a temporary tree with fakes, so what is checked is what they decide: which flags the installer gets, what status.json
// says at each point, that a failed installer brings neo back, that an update that does not stay up is undone once, and that a
// rollback changes nothing when its checks fail. recover.sh, the keys and the root commands are in neo-update-recover.test.ts and
// neo-update-keys.test.ts.

beforeEach(setup);
afterEach(teardown);

describe("update_flags", () => {
	const flags = (probes: string, extra: Record<string, string> = {}) => {
		const r = spawnSync(
			"bash",
			["-c", `. '${join(dirOfScripts, "lib.sh")}'; ${probes}; update_flags`],
			{ encoding: "utf8", env: env(extra) },
		);
		return r.stdout.trim().split("\n");
	};
	const ALL =
		"update_have_cmd() { return 0; }; update_have_file() { return 0; }";
	const NONE =
		"update_have_cmd() { return 1; }; update_have_file() { return 1; }";

	test("a host with every optional part gets only the three flags that are always there", () => {
		expect(flags(ALL)).toEqual(["--yes", "--skip-bridge", "--no-virtio-win"]);
	});

	test("what is not on the host is left out, so the update installs nothing the owner skipped", () => {
		expect(flags(NONE)).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--no-docker",
			"--skip-gateway",
			"--no-cloudflared",
			"--no-nas",
			"--no-tailscale",
		]);
	});

	test("a host that opted out of network flows keeps --no-netflows (I1)", () => {
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_NETFLOWS=off\n");
		expect(flags(ALL)).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--no-netflows",
		]);
	});

	test("a host without the marker gets no --no-netflows, so its first update installs the feature (I1)", () => {
		expect(flags(ALL)).not.toContain("--no-netflows");
		expect(flags(NONE)).not.toContain("--no-netflows");
	});

	test("each probe decides its own flag", () => {
		expect(
			flags(
				'update_have_cmd() { [ "$1" != docker ]; }; update_have_file() { return 0; }',
			),
		).toContain("--no-docker");
		expect(
			flags(
				'update_have_cmd() { return 0; }; update_have_file() { [ "$1" != "$NEO_UPDATE_SYSTEMD/neo-caddy.service" ]; }',
			),
		).toEqual(["--yes", "--skip-bridge", "--no-virtio-win", "--skip-gateway"]);
	});

	test("a host that runs VMs under TCG keeps --allow-tcg", () => {
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_VM_ACCEL=tcg\n");
		expect(flags(ALL)).toContain("--allow-tcg");
	});

	test("never the flags that move the network or fetch the big ISO", () => {
		const list = flags(ALL);
		expect(list).toContain("--skip-bridge");
		expect(list).toContain("--no-virtio-win");
		expect(list.join(" ")).not.toMatch(/--bind|--port|--nic|--login-user/);
	});
});

describe("update_status", () => {
	test("writes JSON the server's schema accepts, 0644, with the text made safe", () => {
		const r = spawnSync(
			"bash",
			[
				"-c",
				`. '${join(dirOfScripts, "lib.sh")}'; update_status ${RUN} update failed 1 ${NEW} 'bad "quote" and \\ back and
newline'`,
			],
			{ encoding: "utf8", env: env() },
		);
		expect(r.status, r.stderr).toBe(0);
		const parsed = status();
		expect(parsed).toMatchObject({
			runId: RUN,
			kind: "update",
			state: "failed",
			exitCode: 1,
			version: NEW,
		});
		expect(parsed.message).not.toMatch(/["\\\n]/);
		expect(statSync(p("root/status.json")).mode & 0o777).toBe(0o644);
		expect(existsSync(p("root/.status.json.tmp"))).toBe(false);
	});

	test("null for an absent exit code and message", () => {
		spawnSync(
			"bash",
			[
				"-c",
				`. '${join(dirOfScripts, "lib.sh")}'; update_status ${RUN} rollback running - ${OLD} -`,
			],
			{ env: env() },
		);
		expect(status()).toMatchObject({
			kind: "rollback",
			state: "running",
			exitCode: null,
			message: null,
		});
	});

	test("the optional fields of a signed update are written when they are well formed and left out when they are not", () => {
		const run = (vars: string) =>
			spawnSync(
				"bash",
				[
					"-c",
					`. '${join(dirOfScripts, "lib.sh")}'; ${vars}; update_status ${RUN} update rolled-back - ${NEW} 'undone'`,
				],
				{ encoding: "utf8", env: env() },
			);
		run(
			`UPDATE_FROM=${OLD} UPDATE_FROM_MIGRATIONS=28 UPDATE_TO_MIGRATIONS=30 UPDATE_CHANNEL=beta UPDATE_KEY_ID=${KEY_ID} UPDATE_REASON='it "failed"' UPDATE_RESTORE_DB=true`,
		);
		expect(status()).toMatchObject({
			state: "rolled-back",
			from: OLD,
			fromMigrations: 28,
			toMigrations: 30,
			channel: "beta",
			keyId: KEY_ID,
			restoreDatabase: true,
		});
		expect(status().reason).not.toMatch(/"/);
		run(
			"UPDATE_FROM='a b' UPDATE_FROM_MIGRATIONS=x UPDATE_TO_MIGRATIONS=-1 UPDATE_CHANNEL=other UPDATE_KEY_ID=abc UPDATE_RESTORE_DB=maybe",
		);
		const bare = status();
		for (const field of [
			"from",
			"fromMigrations",
			"toMigrations",
			"channel",
			"keyId",
			"reason",
			"restoreDatabase",
		])
			expect(bare, field).not.toHaveProperty(field);
	});
});

describe("run.sh", () => {
	const record = () =>
		`echo "$*" > '${p("install-args")}'; cp '${p("root/status.json")}' '${p("status-during")}'`;
	/**
	 * What a real install.sh does that matters here: stage 40 makes its copy of the database (the one of `oldHost` is made
	 * new), and `current` points at the new release.
	 */
	const switchTo = (version = NEW) =>
		`find '${p("state")}' -path '*backup-pre-upgrade*' -name neo.db -exec touch {} +; mkdir -p '${p(`opt/releases/${version}`)}'; ln -sfn releases/${version} '${p("opt/current")}'`;
	const answers = (version = NEW) => {
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), `{"ok":true,"version":"${version}"}`);
	};
	/** The old release is installed and running, with the copy stage 40 made of the database. */
	const oldHost = () => {
		releases(OLD, [OLD]);
		mkdirSync(p("state/backup-pre-upgrade/20270101T000000Z-" + OLD), {
			recursive: true,
		});
		writeFileSync(
			p(`state/backup-pre-upgrade/20270101T000000Z-${OLD}/neo.db`),
			"old data",
		);
		writeFileSync(p("state/neo.db"), "new data");
	};

	test("runs the installer with the derived flags, says running while it works, and succeeded when neod answers with the new version", () => {
		oldHost();
		staged(`${record()}\n${switchTo()}\nexit 0`);
		answers();
		// run.sh asks the real probes (command -v, a file in the unit folder), so the host's own tools must not matter (a CI
		// runner has Docker, a Mac has neither Docker nor the NFS client): every optional part is made present here, and the
		// one flag left to derive is the owner's opt-out of network flows.
		for (const tool of ["docker", "mount.nfs", "tailscale"]) {
			writeFileSync(p(`bin/${tool}`), "#!/bin/bash\nexit 0\n");
			chmodSync(p(`bin/${tool}`), 0o755);
		}
		for (const unit of ["neo-caddy.service", "neo-cloudflared.service"])
			writeFileSync(p(`systemd/${unit}`), "");
		writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_NETFLOWS=off\n");
		const r = sh("run.sh", [RUN]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("install-args"), "utf8").trim()).toBe(
			"--yes --skip-bridge --no-virtio-win --no-netflows",
		);
		expect(JSON.parse(readFileSync(p("status-during"), "utf8"))).toMatchObject({
			runId: RUN,
			state: "running",
			version: NEW,
			from: OLD,
			channel: "release",
			keyId: KEY_ID,
		});
		expect(status()).toMatchObject({
			runId: RUN,
			kind: "update",
			state: "succeeded",
			exitCode: 0,
			version: NEW,
			message: null,
			from: OLD,
			fromMigrations: 28,
			toMigrations: 30,
			channel: "release",
			keyId: KEY_ID,
		});
		noStaged();
		expect(calls().filter((c) => c.includes("start"))).toEqual([]);
		expect(r.stdout).toContain(`update to ${NEW}`);
	});

	test("a run that passed writes highestAfter into highest.json (0644), and keeps the three signed files of the build", () => {
		oldHost();
		staged(switchTo(), NEW, { record: { highestAfter: "9.9.9-rc.1" } });
		answers();
		const r = sh("run.sh", [RUN]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("root/highest.json"), "utf8")).toBe(
			'{"version":"9.9.9-rc.1"}\n',
		);
		expect(statSync(p("root/highest.json")).mode & 0o777).toBe(0o644);
		expect(readdirSync(p(`root/kept/${NEW}`)).sort()).toEqual([
			`neo-${NEW}-linux-amd64.manifest.json`,
			`neo-${NEW}-linux-amd64.manifest.json.minisig2`,
			`neo-${NEW}-linux-amd64.tar.gz`,
		]);
		expect(statSync(p(`root/kept/${NEW}`)).mode & 0o777).toBe(0o755);
		for (const name of readdirSync(p(`root/kept/${NEW}`)))
			expect(statSync(p(`root/kept/${NEW}/${name}`)).mode & 0o777).toBe(0o644);
		expect(existsSync(p("root/staged-files"))).toBe(false);
	});

	test("only the newest two builds stay in kept/", () => {
		oldHost();
		for (const [i, v] of ["0.0.1", "0.0.2"].entries()) {
			mkdirSync(p(`root/kept/${v}`), { recursive: true });
			writeFileSync(p(`root/kept/${v}/x`), "x");
			utimesSync(
				p(`root/kept/${v}`),
				new Date(2020, 1, 1 + i),
				new Date(2020, 1, 1 + i),
			);
		}
		mkdirSync(p("root/kept/not a version"), { recursive: true });
		staged(switchTo());
		answers();
		expect(sh("run.sh", [RUN]).status).toBe(0);
		expect(readdirSync(p("root/kept")).sort()).toEqual([
			NEW,
			"0.0.2",
			"not a version",
		]);
	});

	/** Nothing of a staged build stays on disk: the tree, the record and the three signed files. */
	const noStaged = () => {
		for (const name of ["staged", "staged.json", "staged-files"])
			expect(existsSync(p(`root/${name}`)), name).toBe(false);
	};

	test("a failed update leaves highest.json and kept/ as they were, and no staged build behind", () => {
		oldHost();
		writeFileSync(p("root/highest.json"), '{"version":"0.0.5"}\n');
		staged(`${switchTo()}\nexit 0`);
		// neod never answers with the new version
		answers(OLD);
		sh("run.sh", [RUN]);
		expect(status().state).toBe("rolled-back");
		expect(readFileSync(p("root/highest.json"), "utf8")).toBe(
			'{"version":"0.0.5"}\n',
		);
		expect(existsSync(p("root/kept"))).toBe(false);
		noStaged();
	});

	test("the installer fails before the switch: failed, nothing was changed, neod started again when it is down", () => {
		oldHost();
		staged(`${record()}\nexit 7`);
		const r = sh("run.sh", [RUN]);
		expect(r.status).toBe(7);
		expect(status()).toMatchObject({
			state: "failed",
			exitCode: 7,
			message: "The installer failed (exit code 7); nothing was changed",
		});
		noStaged();
		expect(calls()).toContain("systemctl start neo.service");
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(existsSync(p("root/highest.json"))).toBe(false);
	});

	test("an installer that fails before the switch with neod still running does not restart it", () => {
		oldHost();
		writeFileSync(p("neo-active"), "");
		staged("exit 1");
		sh("run.sh", [RUN]);
		expect(calls().filter((c) => c.includes("start"))).toEqual([]);
		expect(status().state).toBe("failed");
	});

	test("an installer that finishes without switching is a failure, not a success", () => {
		oldHost();
		staged("exit 0");
		answers(OLD);
		expect(sh("run.sh", [RUN]).status).toBe(1);
		expect(status()).toMatchObject({
			state: "failed",
			message: expect.stringContaining("did not switch"),
		});
		noStaged();
	});

	test("the installer fails after the switch: undone once, to the old release, with the database of stage 40 when the migrations differ", () => {
		oldHost();
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), "");
		staged(`${switchTo()}\nexit 9`);
		const r = sh("run.sh", [RUN]);
		expect(r.status).toBe(1);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		// 28 -> 30 migrations: the copy replaces the database
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
		expect(status()).toMatchObject({
			kind: "update",
			state: "rolled-back",
			version: NEW,
			from: OLD,
			reason: expect.stringContaining("exit code 9"),
		});
		expect(
			calls().filter((c) => c === "systemctl stop neo.service"),
		).toHaveLength(1);
		expect(existsSync(p("root/highest.json"))).toBe(false);
		noStaged();
		// the marker of the undo is gone once the status says how it ended
		expect(existsSync(p("root/undoing"))).toBe(false);
	});

	test("an undone update says nothing of sign-outs: the copy is the one of this run, and nobody is signed out", () => {
		oldHost();
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), "");
		staged(`${switchTo()}\nexit 9`);
		sh("run.sh", [RUN]);
		expect(status().message).toBe(
			`The update was undone and ${OLD} is running again`,
		);
		expect(calls().filter((c) => c.includes("sign-out-database"))).toEqual([]);
	});

	test("an undo that has to take a copy of an earlier time signs everybody out, and the status says so", () => {
		oldHost();
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), "");
		const earlier = new Date(Date.now() - 86_400_000);
		utimesSync(
			p(`state/backup-pre-upgrade/20270101T000000Z-${OLD}/neo.db`),
			earlier,
			earlier,
		);
		// an installer that makes no copy of its own
		staged(
			`mkdir -p '${p(`opt/releases/${NEW}`)}'; ln -sfn releases/${NEW} '${p("opt/current")}'\nexit 9`,
		);
		sh("run.sh", [RUN]);
		expect(status()).toMatchObject({
			state: "rolled-back",
			message: `The update was undone and ${OLD} is running again. Everybody was signed out: approve each browser again; API tokens and guests are off`,
		});
		expect(
			calls().filter((c) => c.includes("sign-out-database")),
		).not.toHaveLength(0);
	});

	test("exit 0 but neod does not answer: undone once, without the database when the migrations did not change", () => {
		oldHost();
		staged(switchTo(), NEW, { fromMigrations: 30, toMigrations: 30 });
		writeFileSync(p("neo-active"), "");
		// answers only after the undo (the old release)
		writeFileSync(p("neo-answers"), "");
		const r = sh("run.sh", [RUN]);
		expect(r.status).toBe(1);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		// no database restore: the database is left as it was
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
		expect(status()).toMatchObject({
			state: "rolled-back",
			reason: expect.stringContaining("did not answer"),
		});
	});

	test("exit 0 but neod answers with another version: undone", () => {
		oldHost();
		staged(switchTo());
		answers("9.9.9");
		sh("run.sh", [RUN]);
		expect(status().state).toBe("rolled-back");
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
	});

	describe("the unlock environment of an encrypted host", () => {
		/** An encrypted host: preboot.conf exists, and a stand-in for neo-preboot that records its arguments. */
		const encryptedHost = (rc = 0) => {
			writeFileSync(p("preboot.conf"), '{ "version": 1 }\n');
			writeFileSync(
				p("neo-preboot"),
				`#!/bin/bash\necho "neo-preboot $*" >> '${p("calls")}'\nexit ${rc}\n`,
			);
			chmodSync(p("neo-preboot"), 0o755);
		};
		const paths = () => ({
			NEO_UPDATE_PREBOOT_CONF: p("preboot.conf"),
			NEO_UPDATE_PREBOOT_BIN: p("neo-preboot"),
		});

		test("is rebuilt once neod answers with the new version, so the images carry the new preboot program", () => {
			oldHost();
			encryptedHost();
			staged(switchTo());
			answers();
			const r = sh("run.sh", [RUN], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(calls()).toContain("neo-preboot refresh --now");
			expect(status().state).toBe("succeeded");
			expect(r.stdout).toContain("unlock environment");
		});

		test("a rebuild that fails does not fail the update", () => {
			oldHost();
			encryptedHost(1);
			staged(switchTo());
			answers();
			const r = sh("run.sh", [RUN], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(status().state).toBe("succeeded");
			expect(r.stdout).toContain("could not be rebuilt");
		});

		/** The stand-in's calls, without their times of day: the hold first, then the build. */
		const preboot = () => calls().filter((c) => c.startsWith("neo-preboot"));
		const HOLD = `neo-preboot build-failed neod was rolled back to ${OLD}: the initramfs images are being built again`;

		// the installer of the undone release can have had apt build an image: it carries that release's node and unlock program
		test("is built again, with the release that runs again, after an update that was undone", () => {
			oldHost();
			encryptedHost();
			staged(switchTo());
			answers("9.9.9");
			sh("run.sh", [RUN], paths());
			expect(status().state).toBe("rolled-back");
			expect(preboot()).toEqual([HOLD, "neo-preboot refresh --now"]);
		});

		// review m10: such a release cannot rebuild the unlock environment and its panel does not know the host is encrypted
		const beforePreboot = () =>
			rmSync(p(`opt/releases/${OLD}/app/dist/preboot/main.js`));

		test("a rollback by hand to a release from before preboot encryption is refused, and nothing is touched", () => {
			releases();
			beforePreboot();
			encryptedHost();
			const r = sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(3);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
			expect(preboot()).toEqual([]);
			expect(calls()).not.toContain("systemctl stop neo.service");
			expect(status().message).toContain("before preboot encryption");
		});

		test("the undo of an update goes back to it all the same, and says what that means", () => {
			releases();
			beforePreboot();
			encryptedHost();
			writeFileSync(p("neo-answers"), "");
			const r = sh("rollback.sh", [RUN, OLD, "no-db", "--auto"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
			expect(r.stdout).toContain("cannot be rebuilt");
		});

		test("a plain host rolls back to it as before", () => {
			releases();
			beforePreboot();
			writeFileSync(p("neo-answers"), "");
			const r = sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
		});

		test("a rollback holds the reboot back and rebuilds the images", () => {
			releases();
			encryptedHost();
			writeFileSync(p("neo-answers"), "");
			const r = sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(preboot()).toEqual([HOLD, "neo-preboot refresh --now"]);
			expect(status().state).toBe("succeeded");
		});

		// review of the merge fix, n2: recover.sh finds a switched release and calls the run done, so a hold recorded after the switch is lost with the power
		test("the hold is recorded before the release is switched", () => {
			releases();
			encryptedHost();
			writeFileSync(
				p("neo-preboot"),
				`#!/bin/bash\n[ "$1" != build-failed ] || readlink '${p("opt/current")}' >'${p("at-hold")}'\n`,
			);
			writeFileSync(p("neo-answers"), "");
			sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(readFileSync(p("at-hold"), "utf8").trim()).toBe(`releases/${NEW}`);
		});

		test("a switch that fails says so and builds with the release that still runs, which ends the hold", () => {
			releases();
			encryptedHost();
			writeFileSync(p("neo-answers"), "");
			writeFileSync(
				p("bin/mv"),
				'#!/bin/bash\nfor a in "$@"; do case "$a" in */current.new) exit 1 ;; esac; done\nexec /bin/mv "$@"\n',
			);
			const r = sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(4);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
			expect(preboot()).toEqual([HOLD, "neo-preboot refresh --now"]);
			expect(calls()).toContain("systemctl start neo.service");
			expect(status()).toMatchObject({ state: "failed" });
		});

		// review of n1 to n7, m7: the database is put back before the switch, so "nothing changed" is not what happened
		const switchFails = () =>
			writeFileSync(
				p("bin/mv"),
				'#!/bin/bash\nfor a in "$@"; do case "$a" in */current.new) exit 1 ;; esac; done\nexec /bin/mv "$@"\n',
				{ mode: 0o755 },
			);

		test.each([
			["with a copy of the newer database", true],
			["without one (started from the shell)", false],
		])(
			"a switch that fails after the database was put back says so, %s",
			(_name, saved) => {
				releases();
				writeFileSync(p("state/neo.db"), "new data");
				const copy = p(`state/backups/pre-update-${OLD}.db`);
				writeFileSync(copy, "old data");
				utimesSync(copy, new Date(2020, 1, 1), new Date(2020, 1, 1));
				if (saved)
					writeFileSync(p(`state/backups/pre-rollback-${NEW}.db`), "new data");
				switchFails();
				const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
				expect(r.status, r.stderr + r.stdout).toBe(6);
				expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
				expect(status()).toMatchObject({
					state: "failed",
					message: expect.stringContaining(
						`${NEW} still runs, but its database is already the copy from before the update`,
					),
				});
				expect(r.stdout).toContain(
					saved
						? `first copy away what was saved since then: ${p(`state/backups/pre-rollback-${NEW}.db`)}`
						: "What was saved since then is not in neod now",
				);
			},
		);

		test("a rollback after which neod does not answer leaves the hold and builds nothing with that release", () => {
			releases();
			encryptedHost();
			const r = sh("rollback.sh", [RUN, OLD, "no-db"], paths());
			expect(r.status).toBe(5);
			expect(preboot()).toEqual([HOLD]);
		});

		test("a rollback at boot holds the reboot and starts the build without waiting for it", () => {
			releases();
			encryptedHost();
			const r = sh("rollback.sh", [RUN, OLD, "no-db", "--boot"], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(preboot()).toEqual([HOLD]);
			expect(calls()).toContain(
				"systemctl start --no-block neo-preboot-refresh.service",
			);
		});

		test("a host that is not encrypted never calls it", () => {
			oldHost();
			encryptedHost();
			rmSync(p("preboot.conf"));
			staged(switchTo());
			answers();
			const r = sh("run.sh", [RUN], paths());
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(calls().some((c) => c.startsWith("neo-preboot"))).toBe(false);
		});

		test("the two paths are not honoured without the test marker", () => {
			oldHost();
			encryptedHost();
			staged(switchTo());
			answers();
			rmSync(p("test-only"));
			const r = sh("run.sh", [RUN], paths());
			expect(calls().some((c) => c.startsWith("neo-preboot"))).toBe(false);
			expect(r.stdout + r.stderr).not.toContain("unlock environment");
		});
	});

	test("neod answers once and not again 30 seconds later: undone", () => {
		oldHost();
		staged(switchTo());
		answers();
		writeFileSync(p("neo-answers-once"), "");
		sh("run.sh", [RUN]);
		expect(status().state).toBe("rolled-back");
	});

	test("the undo fails: failed, and the reason names the command for the owner", () => {
		oldHost();
		// the old release has no Node that runs: rollback.sh refuses it before it stops anything
		rmSync(p(`opt/releases/${OLD}/node`));
		staged(`${switchTo()}\nexit 0`);
		sh("run.sh", [RUN]);
		const last = status();
		expect(last).toMatchObject({
			state: "failed",
			message: "The update failed and going back also failed",
		});
		expect(last.reason).toContain(`sudo neo update rollback ${OLD}`);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		noStaged();
		expect(existsSync(p("root/undoing"))).toBe(false);
	});

	test("without staged.json, or with one for another version, nothing is installed", () => {
		oldHost();
		staged(`${record()}\nexit 0`, NEW, { record: null });
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(status()).toMatchObject({
			state: "failed",
			message: expect.stringContaining("no record of a signature check"),
		});
		// a run that cannot start clears what was staged, so each case stages again
		noStaged();
		staged(`${record()}\nexit 0`);
		writeFileSync(
			p("root/staged.json"),
			JSON.stringify({
				channel: "release",
				version: "0.0.0-other",
				keyId: KEY_ID,
				highestAfter: NEW,
			}),
		);
		expect(sh("run.sh", [RUN]).status).toBe(3);
		noStaged();
		staged(`${record()}\nexit 0`);
		writeFileSync(
			p("root/staged.json"),
			JSON.stringify({
				channel: "release",
				version: NEW,
				keyId: "nothex",
				highestAfter: NEW,
			}),
		);
		expect(sh("run.sh", [RUN]).status).toBe(3);
		noStaged();
		staged(`${record()}\nexit 0`);
		// a record anybody can write is not a record
		writeFileSync(
			p("root/staged.json"),
			JSON.stringify({
				channel: "release",
				version: NEW,
				keyId: KEY_ID,
				highestAfter: NEW,
			}),
		);
		chmodSync(p("root/staged.json"), 0o666);
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(existsSync(p("install-args"))).toBe(false);
	});

	test("a run id that is not 16 hex digits starts nothing and writes nothing", () => {
		oldHost();
		staged(`${record()}\nexit 0`);
		rmSync(p("root/status.json"));
		for (const id of [
			"",
			"xyz",
			"0123456789abcdeg",
			"0123456789abcde",
			"../../etc/passwd",
			`${RUN}0`,
		]) {
			const r = sh("run.sh", id === "" ? [] : [id]);
			expect(r.status, id).toBe(2);
		}
		expect(existsSync(p("install-args"))).toBe(false);
		expect(existsSync(p("root/status.json"))).toBe(false);
	});

	test("a staged tree anybody else can write, a link in its place, or a bad VERSION is not run", () => {
		oldHost();
		const tampers: Array<() => void> = [
			() => chmodSync(p("root/staged/neo/install/install.sh"), 0o775),
			() => chmodSync(p("root/staged/neo"), 0o777),
			() => writeFileSync(p("root/staged/neo/VERSION"), "../../etc\n"),
			() => {
				rmSync(p("root/staged/neo/install/install.sh"));
				symlinkSync("/bin/true", p("root/staged/neo/install/install.sh"));
			},
		];
		for (const tamper of tampers) {
			// a run that cannot start clears what was staged: each case stages again
			staged(`${record()}\nexit 0`);
			tamper();
			expect(sh("run.sh", [RUN]).status).toBe(3);
			expect(status()).toMatchObject({
				state: "failed",
				message: "The staged release is missing or not intact",
			});
			noStaged();
		}
		expect(existsSync(p("install-args"))).toBe(false);
	});

	test("nothing staged at all", () => {
		expect(sh("run.sh", [RUN]).status).toBe(3);
		expect(status().state).toBe("failed");
	});
});

describe("update_health_ok", () => {
	const health = (seconds = 3) =>
		spawnSync(
			"bash",
			[
				"-c",
				`. '${join(dirOfScripts, "lib.sh")}'; update_health_ok ${NEW} ${seconds}`,
			],
			{ encoding: "utf8", env: env() },
		).status;

	test("true when neod answers with the version, twice", () => {
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), `{"ok":true,"version":"${NEW}"}`);
		expect(health()).toBe(0);
		// asked twice: once, then again after the wait
		expect(calls().filter((c) => c.startsWith("curl"))).toHaveLength(2);
	});

	test("false for another version, for no answer, for a service that is not active, and for a second answer that does not come", () => {
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), '{"ok":true,"version":"9.9.9"}');
		expect(health()).toBe(1);
		rmSync(p("neo-answers"));
		expect(health()).toBe(1);
		writeFileSync(p("neo-answers"), `{"ok":true,"version":"${NEW}"}`);
		rmSync(p("neo-active"));
		expect(health()).toBe(1);
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers-once"), "");
		expect(health()).toBe(1);
	});
});

// A worker box (second server) has no panel: no neo.service and no /healthz. What "up" means there is the agent of box 1's key
// answering with the new release (install/update/lib.sh, update_agent_says).
describe("a worker box", () => {
	/** A fake `neo-agent` (the forced command of box 1's key) that says hello with `release`, or does not start (`null`). */
	const agent = (release: string | null) => {
		writeFileSync(
			p("bin/neo-agent"),
			release === null
				? "#!/bin/bash\nexit 1\n"
				: `#!/bin/bash\necho "agent $*" >> '${p("calls")}'\necho '{"v":1,"release":"${release}","machineId":"0123456789abcdef0123456789abcdef","role":"worker"}'\nread -r _line || true\n`,
		);
		chmodSync(p("bin/neo-agent"), 0o755);
	};
	const workerEnv = () => ({ NEO_UPDATE_AGENT: p("bin/neo-agent") });
	beforeEach(() => {
		writeFileSync(p("neo.env"), "NEO_HOST=real\nNEO_ROLE=worker\n");
	});

	test("update_health_ok asks the agent, twice, and never neo.service or /healthz", () => {
		agent(NEW);
		const r = spawnSync(
			"bash",
			["-c", `. '${join(dirOfScripts, "lib.sh")}'; update_health_ok ${NEW} 3`],
			{ encoding: "utf8", env: env(workerEnv()) },
		);
		expect(r.status, r.stderr).toBe(0);
		expect(calls().filter((c) => c.startsWith("agent"))).toHaveLength(2);
		expect(calls().filter((c) => c.startsWith("curl"))).toEqual([]);
		expect(calls().filter((c) => c.includes("neo.service"))).toEqual([]);
		// the agent is started as the service user, like sshd starts it for box 1
		expect(calls().some((c) => c.startsWith("runuser -u neo -- "))).toBe(true);
	});

	test("update_health_ok is false for another release and for an agent that does not start", () => {
		for (const release of ["9.9.9", null]) {
			agent(release);
			const r = spawnSync(
				"bash",
				[
					"-c",
					`. '${join(dirOfScripts, "lib.sh")}'; update_health_ok ${NEW} 3`,
				],
				{ encoding: "utf8", env: env(workerEnv()) },
			);
			expect(r.status, String(release)).toBe(1);
		}
	});

	test("a panel host is still asked through /healthz, whatever an agent says", () => {
		writeFileSync(p("neo.env"), "NEO_PORT=8080\n");
		agent(NEW);
		writeFileSync(p("neo-active"), "");
		writeFileSync(p("neo-answers"), `{"ok":true,"version":"${NEW}"}`);
		const r = spawnSync(
			"bash",
			["-c", `. '${join(dirOfScripts, "lib.sh")}'; update_health_ok ${NEW} 3`],
			{ encoding: "utf8", env: env(workerEnv()) },
		);
		expect(r.status).toBe(0);
		expect(calls().filter((c) => c.startsWith("agent"))).toEqual([]);
	});

	test("run.sh: the update succeeds when the agent answers with the new release, with the role passed to the installer", () => {
		releases(OLD, [OLD]);
		agent(NEW);
		staged(
			`echo "$*" > '${p("install-args")}'\nmkdir -p '${p(`opt/releases/${NEW}`)}'; ln -sfn releases/${NEW} '${p("opt/current")}'\nexit 0`,
		);
		const r = sh("run.sh", [RUN], workerEnv());
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("install-args"), "utf8")).toContain("--role worker");
		expect(status()).toMatchObject({ state: "succeeded", version: NEW });
		expect(calls().filter((c) => c.includes("neo.service"))).toEqual([]);
	});

	test("run.sh: an agent that does not answer with the new release undoes the update", () => {
		releases(OLD, [OLD]);
		agent(OLD);
		staged(
			`mkdir -p '${p(`opt/releases/${NEW}`)}'; ln -sfn releases/${NEW} '${p("opt/current")}'\nexit 0`,
		);
		const r = sh("run.sh", [RUN], workerEnv());
		expect(r.status).not.toBe(0);
		// the old release is back (the undo of rollback.sh asks the same agent, which says the old release)
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(status()).toMatchObject({ state: "rolled-back" });
		expect(calls().filter((c) => c.includes("neo.service"))).toEqual([]);
	});

	test("rollback.sh waits for the agent, not for neod, and does not stop or start neo.service", () => {
		releases(NEW, [OLD, NEW]);
		agent(OLD);
		const r = sh("rollback.sh", [RUN, OLD, "no-db"], workerEnv());
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(status()).toMatchObject({ state: "succeeded", kind: "rollback" });
		expect(calls().filter((c) => c.includes("neo.service"))).toEqual([]);
		expect(calls().filter((c) => c.startsWith("curl"))).toEqual([]);
	});

	test("rollback.sh says failed when the agent does not come back with that release", () => {
		releases(NEW, [OLD, NEW]);
		agent(NEW);
		const r = sh("rollback.sh", [RUN, OLD, "no-db"], workerEnv());
		expect(r.status).toBe(5);
		expect(status()).toMatchObject({ state: "failed", exitCode: 5 });
	});
});

describe("rollback.sh", () => {
	const dbWith = (text: string) => writeFileSync(p("state/neo.db"), text);
	beforeEach(() => {
		releases();
		writeFileSync(p("neo-answers"), "");
		utimesSync(
			p(`opt/releases/${OLD}`),
			new Date(2020, 1, 1),
			new Date(2020, 1, 1),
		);
	});

	test("no-db: stops neod, points current at the older release, touches it, starts neod, and says succeeded", () => {
		const r = sh("rollback.sh", [RUN, OLD, "no-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(statSync(p(`opt/releases/${OLD}`)).mtimeMs).toBeGreaterThan(
			Date.now() - 60_000,
		);
		const order = calls().filter((c) => c.startsWith("systemctl"));
		expect(order.indexOf("systemctl stop neo.service")).toBeGreaterThanOrEqual(
			0,
		);
		expect(order.indexOf("systemctl start neo.service")).toBeGreaterThan(
			order.indexOf("systemctl stop neo.service"),
		);
		// the helper (root, not part of neo.service) is stopped after the swap and before neo starts, so its socket starts it again from the
		// release that runs now (stage 67 does the same on every update)
		const helperStop = order.indexOf("systemctl stop neo-helper.service");
		expect(helperStop).toBeGreaterThan(
			order.indexOf("systemctl stop neo.service"),
		);
		expect(order.indexOf("systemctl start neo.service")).toBeGreaterThan(
			helperStop,
		);
		expect(status()).toMatchObject({
			runId: RUN,
			kind: "rollback",
			state: "succeeded",
			exitCode: 0,
			version: OLD,
			restoreDatabase: false,
		});
	});

	test("with-db: the copy replaces the database while neod is stopped, and the newer release's -wal and -shm go", () => {
		dbWith("new data");
		writeFileSync(p("state/neo.db-wal"), "wal");
		writeFileSync(p("state/neo.db-shm"), "shm");
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
		expect(statSync(p("state/neo.db")).mode & 0o777).toBe(0o600);
		expect(existsSync(p("state/neo.db-wal"))).toBe(false);
		expect(existsSync(p("state/neo.db-shm"))).toBe(false);
		// the copy itself is kept
		expect(existsSync(p(`state/backups/pre-update-${OLD}.db`))).toBe(true);
		// the copy lies in neo's folder: it is read with neo's rights, never by root
		expect(calls().some((c) => c.startsWith("runuser -u neo -- "))).toBe(true);
		expect(status().restoreDatabase).toBe(true);
	});

	test("with-db: a link that stands where the copy is written is replaced, not followed", () => {
		dbWith("new data");
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "old data");
		writeFileSync(p("elsewhere"), "keep");
		symlinkSync(p("elsewhere"), p("state/neo.db.restore"));
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("elsewhere"), "utf8")).toBe("keep");
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
	});

	/**
	 * The Node of the releases, recording what it is asked to do. `answers` says per release the exit code of the command that
	 * signs out; a release that is not named answers 0.
	 */
	const signOutNode = (answers: Record<string, number> = {}) => {
		for (const v of [OLD, NEW]) {
			rmSync(p(`opt/releases/${v}/node`));
			mkdirSync(p(`opt/releases/${v}/node/bin`), { recursive: true });
			writeFileSync(
				p(`opt/releases/${v}/node/bin/node`),
				`#!/bin/bash\necho "node ${v} $* [$(cat "\${@: -1}" 2>/dev/null)] current=$(readlink '${p("opt/current")}')" >> '${p("calls")}'\nexit ${answers[v] ?? 0}\n`,
			);
			chmodSync(p(`opt/releases/${v}/node/bin/node`), 0o755);
		}
	};
	const signOuts = () => calls().filter((c) => c.startsWith("node "));
	const copyOf = (text: string) =>
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), text);

	test("with-db signs the restored file out with the running release, as neo, before the switch", () => {
		signOutNode();
		dbWith("new data");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(signOuts()).toEqual([
			`node ${NEW} ${p("opt/current/app/dist/cli/neo.js")} signin sign-out-database ${p("state/neo.db")} [old data] current=releases/${NEW}`,
		]);
		expect(
			calls().some(
				(c) =>
					c.startsWith("runuser -u neo -- ") && c.includes("sign-out-database"),
			),
		).toBe(true);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
		expect(existsSync(p("state/neo.db.before-rollback"))).toBe(false);
	});

	test("with-db: a failure to sign out changes neither release nor database", () => {
		signOutNode({ [NEW]: 1, [OLD]: 1 });
		dbWith("new data");
		writeFileSync(p("state/neo.db-wal"), "new wal");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(4);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
		expect(readFileSync(p("state/neo.db-wal"), "utf8")).toBe("new wal");
		expect(existsSync(p(`state/neo.db.before-rollback-${RUN}`))).toBe(false);
		expect(calls()).toContain("systemctl start neo.service");
		expect(status()).toMatchObject({ state: "failed", exitCode: 4 });
	});

	test("with-db from a release that has no such command asks another installed one", () => {
		signOutNode({ [NEW]: 2 });
		dbWith("new data");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(signOuts().map((c) => c.split(" ")[1])).toEqual([NEW, OLD]);
	});

	test("a release whose command fails leaves it to the next installed one", () => {
		signOutNode({ [NEW]: 1 });
		dbWith("new data");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(signOuts().map((c) => c.split(" ")[1])).toEqual([NEW, OLD]);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("old data");
	});

	/** What stands beside the copies when an update is being undone: the run's status, and stage 40's copies with their times. */
	const START = new Date(Date.now() - 600_000);
	const at = (file: string, time: Date) => utimesSync(file, time, time);
	const updating = (runId = RUN) => {
		writeFileSync(
			p("root/status.json"),
			`{"runId":"${runId}","kind":"update","state":"running","version":"${NEW}"}\n`,
		);
		chmodSync(p("root/status.json"), 0o644);
		at(p("root/status.json"), START);
	};
	const stage40 = (name: string, text: string, after: number) => {
		const folder = p(`state/backup-pre-upgrade/${name}-${OLD}`);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "neo.db"), text);
		at(join(folder, "neo.db"), new Date(START.getTime() + after));
	};

	test.each(["--auto", "--boot"])(
		"the undo of an update (%s) with the copy of this run signs nobody out, although no release could",
		(flag) => {
			signOutNode({ [NEW]: 1, [OLD]: 1 });
			dbWith("new data");
			updating();
			stage40("20260101T000000Z", "this run's copy", 60_000);
			const r = sh("rollback.sh", [RUN, OLD, "with-db", flag]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(signOuts()).toEqual([]);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("this run's copy");
			expect(existsSync(p("root/signed-out"))).toBe(false);
		},
	);

	test("the copy of this run is taken before one that is named later, from a time the clock was ahead", () => {
		signOutNode();
		dbWith("new data");
		updating();
		stage40("20260101T000000Z", "this run's copy", 60_000);
		stage40("20990101T000000Z", "from a clock ahead", 100 * 86_400_000);
		const r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("this run's copy");
		expect(signOuts()).toEqual([]);
	});

	/** Every way an undo can lack the copy of its own run. */
	const notOfThisRun: [string, () => void][] = [
		[
			"a copy made before the run",
			() => {
				updating();
				stage40("20260101T000000Z", "other copy", -86_400_000);
			},
		],
		[
			"a copy from the future",
			() => {
				updating();
				stage40("20990101T000000Z", "other copy", 100 * 86_400_000);
			},
		],
		[
			"only the online copy",
			() => {
				updating();
				copyOf("other copy");
				at(p(`state/backups/pre-update-${OLD}.db`), START);
			},
		],
		[
			"a status of another run",
			() => {
				updating("ffffffffffffffff");
				stage40("20260101T000000Z", "other copy", 60_000);
			},
		],
	];

	test.each(notOfThisRun)(
		"an undo with %s signs out like a rollback that was asked for",
		(_name, arrange) => {
			signOutNode();
			dbWith("new data");
			arrange();
			const r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(signOuts()).toHaveLength(1);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("other copy");
			expect(readFileSync(p("root/signed-out"), "utf8").trim()).toBe(RUN);
		},
	);

	test.each(notOfThisRun)(
		"an undo with %s changes nothing when no release can sign it out",
		(_name, arrange) => {
			signOutNode({ [NEW]: 1, [OLD]: 1 });
			dbWith("new data");
			arrange();
			const r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
			expect(r.status, r.stderr + r.stdout).toBe(4);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		},
	);

	test("a rollback run again at boot is as strict as the first try", () => {
		signOutNode({ [NEW]: 1, [OLD]: 1 });
		dbWith("new data");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db", "--boot-again"]);
		expect(r.status, r.stderr + r.stdout).toBe(4);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
		expect(calls().filter((c) => /neo\.service/.test(c))).toEqual([]);
	});

	test.each([
		["before the copy was in place", () => {}],
		["after the copy was in place", () => dbWith("old data")],
	])(
		"with-db: a run that was interrupted %s does not lose the database it set aside",
		(_when, arrange) => {
			signOutNode({ [NEW]: 1, [OLD]: 1 });
			writeFileSync(p(`state/neo.db.before-rollback-${RUN}`), "new data");
			arrange();
			copyOf("old data");
			const r = sh("rollback.sh", [RUN, OLD, "with-db", "--boot-again"]);
			expect(r.status, r.stderr + r.stdout).toBe(4);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
		},
	);

	test("with-db: a power cut between the database and its -wal loses neither", () => {
		signOutNode({ [NEW]: 1, [OLD]: 1 });
		writeFileSync(p(`state/neo.db.before-rollback-${RUN}`), "new data");
		writeFileSync(p("state/neo.db-wal"), "new wal");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db", "--boot-again"]);
		expect(r.status, r.stderr + r.stdout).toBe(4);
		expect(readFileSync(p("state/neo.db-wal"), "utf8")).toBe("new wal");
	});

	test("with-db: what an earlier run left aside is not taken for this one's", () => {
		signOutNode({ [NEW]: 1, [OLD]: 1 });
		writeFileSync(p("state/neo.db.before-rollback-ffffffffffffffff"), "stale");
		dbWith("new data");
		copyOf("old data");
		const r = sh("rollback.sh", [RUN, OLD, "with-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(4);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
	});

	test("no-db touches no database and signs nobody out", () => {
		signOutNode();
		dbWith("new data");
		const r = sh("rollback.sh", [RUN, OLD, "no-db"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(signOuts()).toEqual([]);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
	});

	test("refuses, before it stops anything, the running release, an unknown one, a missing copy, and bad arguments", () => {
		dbWith("new data");
		for (const args of [
			[RUN, NEW, "no-db"],
			[RUN, "0.0.0-nope", "no-db"],
			[RUN, OLD, "with-db"],
			[RUN, "../x", "no-db"],
			[RUN, OLD, "maybe"],
			["bad", OLD, "no-db"],
			[RUN, OLD, "no-db", "--unknown"],
		]) {
			const r = sh("rollback.sh", args);
			expect(r.status, args.join(" ")).not.toBe(0);
		}
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${NEW}`);
		expect(readFileSync(p("state/neo.db"), "utf8")).toBe("new data");
	});

	test("a copy that is a link is not used", () => {
		writeFileSync(p("elsewhere.db"), "x");
		symlinkSync(p("elsewhere.db"), p(`state/backups/pre-update-${OLD}.db`));
		expect(sh("rollback.sh", [RUN, OLD, "with-db"]).status).toBe(3);
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
	});

	test("a neod that does not answer afterwards is reported as failed", () => {
		rmSync(p("neo-answers"));
		const r = sh("rollback.sh", [RUN, OLD, "no-db"]);
		expect(r.status).toBe(5);
		expect(status()).toMatchObject({
			state: "failed",
			exitCode: 5,
			message: expect.stringContaining("did not answer"),
		});
		expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
	});

	describe("--auto (the undo of an update)", () => {
		const upgradeCopy = (time: string, db: string, extra = false) => {
			const folder = p(`state/backup-pre-upgrade/${time}-${OLD}`);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, "neo.db"), db);
			if (extra) {
				writeFileSync(join(folder, "neo.db-wal"), "old wal");
				writeFileSync(join(folder, "neo.db-shm"), "old shm");
			}
		};

		test("writes no status itself: the caller's status stays", () => {
			writeFileSync(p("root/status.json"), '{"runId":"mine"}');
			const r = sh("rollback.sh", [RUN, OLD, "no-db", "--auto"]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readFileSync(p("root/status.json"), "utf8")).toBe(
				'{"runId":"mine"}',
			);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
			expect(calls()).toContain("systemctl stop neo.service");
			expect(calls()).toContain("systemctl start neo.service");
		});

		test("with-db prefers the newest copy stage 40 made, with its -wal and -shm, over the online copy", () => {
			dbWith("new data");
			writeFileSync(p("state/neo.db-wal"), "new wal");
			writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "online copy");
			upgradeCopy("20270101T000000Z", "older stage 40 copy");
			upgradeCopy("20270102T000000Z", "newest stage 40 copy", true);
			// a copy of another release is not taken
			mkdirSync(p("state/backup-pre-upgrade/20270103T000000Z-0.0.0-other"), {
				recursive: true,
			});
			writeFileSync(
				p("state/backup-pre-upgrade/20270103T000000Z-0.0.0-other/neo.db"),
				"other release",
			);
			const r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe(
				"newest stage 40 copy",
			);
			expect(readFileSync(p("state/neo.db-wal"), "utf8")).toBe("old wal");
			expect(readFileSync(p("state/neo.db-shm"), "utf8")).toBe("old shm");
			// restored through the neo user
			expect(
				calls().filter((c) => c.startsWith("runuser -u neo -- sh ")).length,
			).toBe(3);
		});

		test("with-db falls back to the online copy, and refuses before it stops anything when there is none", () => {
			dbWith("new data");
			let r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
			expect(r.status).toBe(3);
			expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
			writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "online copy");
			r = sh("rollback.sh", [RUN, OLD, "with-db", "--auto"]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readFileSync(p("state/neo.db"), "utf8")).toBe("online copy");
		});

		test("--boot switches the release and touches neither the service nor the health check", () => {
			const r = sh("rollback.sh", [RUN, OLD, "no-db", "--boot"]);
			expect(r.status, r.stderr + r.stdout).toBe(0);
			expect(readlinkSync(p("opt/current"))).toBe(`releases/${OLD}`);
			expect(calls().filter((c) => /neo\.service/.test(c))).toEqual([]);
			expect(calls().filter((c) => c.startsWith("curl"))).toEqual([]);
		});
	});
});

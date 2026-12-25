import { execFileSync } from "node:child_process";
import {
	cpSync,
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
	copyTrpcWs,
	install,
	ok,
	releaseTarball,
	releaseVersion,
	removeNeo,
	root,
	run,
	sh,
	sha,
	skipRealHost,
} from "./helpers.js";
import { loginOnTarget } from "./vm-api.js";

const remote = `/var/tmp/neo-install-test-${process.pid}`;
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const RECOVERY = /([0-9a-f]{8}-){7}[0-9a-f]{8}/;
// The default of a fresh install (install/stages/20-user-dirs.sh).
const DOCKER_FEATURES = [
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
];
// What 2c wrote as its default; an install that still has exactly this gets the Docker features too (3.N).
const TWOC_FEATURES =
	"home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,machines.qemu-log,machines.web-address,machines.backups,terminal,terminal.vms,settings,settings.network,settings.storage,settings.backups,gateway,gateway.lan-dns";
// What phase 3 wrote as its default (2c plus Docker); an install that still has exactly this gets the Desktop view too (M7).
const PHASE3_FEATURES = `${TWOC_FEATURES},${DOCKER_FEATURES.join(",")}`;
const DESKTOP_FEATURES = ["desktop", "desktop.services"];
// What the Assistant era wrote as its default (phase 3 plus the Desktop view, Notes, Updates, Activity and the Assistant); an install that still has exactly this gets the saved ssh servers too.
const ASSISTANT_FEATURES = `${PHASE3_FEATURES},${DESKTOP_FEATURES.join(",")},notes,updates,activity,assistant`;
// The Assistant era's default plus `terminal.servers` (the default of the Desktop view era, without `notes`, of the Notes era, without `updates` and `activity`, and of the Activity era, without `assistant`, are migrated to this too).
const DEFAULT_FEATURES = `${ASSISTANT_FEATURES},terminal.servers`;
// What phase 2 wrote as its default; an install that still has exactly this gets the 2c default.
const PHASE2_FEATURES =
	"home,machines,machines.export,machines.iso-url,machines.iso-nas,machines.memory-snapshots,terminal,terminal.vms,settings";
const GATEWAY_FEATURES = [
	"gateway",
	"gateway.lan-dns",
	"settings.network",
	"machines.web-address",
	"docker.tunnel",
	"desktop.services",
];
const NAS_FEATURES = [
	"settings.storage",
	"machines.backups",
	"settings.backups",
	"docker.nas",
	"docker.backups",
];
const without = (list: string, names: string[]) =>
	list
		.split(",")
		.filter((name) => !names.includes(name))
		.join(",");
// An owner's own list on a host without NEO_FEATURES_OFFERED (the tests delete both lines) keeps its names and order and gets
// at most two names at its end: `desktop`, which every host has (stage 20, the shell keeps its settings in it), and
// `terminal.servers`, the one name such a host was not offered yet (not desktop.services: that stays the owner's choice).
const upgraded = (list: string) =>
	["desktop", "terminal.servers"].reduce(
		(all, name) =>
			`,${all},`.includes(`,${name},`) ? all : `${all ? `${all},` : ""}${name}`,
		list,
	);
const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;

const mainPid = () =>
	ok([
		"systemctl",
		"show",
		"neo.service",
		"--property",
		"MainPID",
		"--value",
	]).trim();

function trpc(path: string, body: unknown, origin = ORIGIN, cookie?: string) {
	const r = run([
		"curl",
		"-sS",
		"-i",
		"--max-time",
		"10",
		"-X",
		"POST",
		"-H",
		"content-type: application/json",
		"-H",
		`origin: ${origin}`,
		...(cookie ? ["-H", `cookie: ${cookie}`] : []),
		"-d",
		JSON.stringify(body),
		`http://127.0.0.1:8080/trpc/${path}`,
	]);
	const status = Number(/^HTTP\/\S+ (\d+)/.exec(r.out)?.[1]);
	return { status, text: r.out };
}

describe.skipIf(skipRealHost)("install.sh core", () => {
	let work = "";
	let version = "";
	let version2 = "";
	let firstToken = "";
	// Every setup token the installer printed; none may ever appear in the service log.
	const tokens: string[] = [];
	// The container's clock just before this suite's first install: the journal check reads only entries since then.
	let installedAt = "";
	let legacyAbsent: string[] = [];
	let cookie = "";

	beforeAll(() => {
		version = releaseVersion();
		version2 = `${version}-upgrade`;

		work = mkdtempSync(join(tmpdir(), "neo-install-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		// The second release is the same build under another version: an upgrade needs nothing else.
		cpSync(work, `${work}-b`, { recursive: true, verbatimSymlinks: true });
		writeFileSync(join(`${work}-b`, "neo", "VERSION"), `${version2}\n`);
		const appPkg = join(`${work}-b`, "neo", "app", "package.json");
		const json = JSON.parse(readFileSync(appPkg, "utf8"));
		json.version = version2;
		writeFileSync(appPkg, JSON.stringify(json));

		removeNeo();
		// The legacy folders a fresh install must not make: those that are not there now.
		legacyAbsent = sh(
			"for d in /srv/data /srv/icloud /srv/takeout; do [ -e $d ] || [ -L $d ] || echo $d; done",
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		ok(["mkdir", "-p", `${remote}/a`, `${remote}/b`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", ["cp", `${work}-b/.`, `${container}:${remote}/b/`]);
	}, 60 * 60_000);

	afterAll(() => {
		rmSync(work, { recursive: true, force: true });
		rmSync(`${work}-b`, { recursive: true, force: true });
		run(["rm", "-rf", remote]);
	});

	it("refuses bad arguments, non-root and a Node tarball that fails its checksum, and installs nothing", () => {
		expect(install(`${remote}/a`, "--port", "80").err).toMatch(/--port/);
		for (const bind of ["not an ip", "dead", "999.1.1.1", "1.2.3", "1::2::3"]) {
			expect(install(`${remote}/a`, "--bind", bind).err, bind).toMatch(
				/--bind/,
			);
		}
		const asUser = run(["bash", `${remote}/a/neo/install/install.sh`], "user");
		expect(asUser.status).not.toBe(0);
		expect(asUser.err).toMatch(/run as root/);

		sh(
			`cp -a ${remote}/a ${remote}/bad && sed -i 's/^./0/' ${remote}/bad/neo/node/SHA256SUMS`,
		);
		const bad = install(`${remote}/bad`);
		expect(bad.status).not.toBe(0);
		expect(bad.err).toMatch(/SHA-256/);
		expect(run(["test", "-e", "/opt/neo/node/bin/node"]).status).not.toBe(0);
		run(["rm", "-rf", `${remote}/bad`]);
		// about a dozen docker exec calls and a copy of the release: 5 s is too tight on a loaded target
	}, 60_000);

	it("a fresh install succeeds, shows the recovery code and one setup link", () => {
		installedAt = sh("date -u '+%Y-%m-%d %H:%M:%S'").trim();
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(r.out.match(new RegExp(RECOVERY, "g"))).toHaveLength(1);
		const url = SETUP_URL.exec(r.out);
		expect(url).not.toBeNull();
		firstToken = url?.[1] ?? "";
		tokens.push(firstToken);
		// The origins in force, and how to add a name.
		const origins = /^NEO_ORIGINS=(.*)$/m.exec(sh("cat /etc/neo/neo.env"))?.[1];
		expect(r.out).toContain(`NEO_ORIGINS=${origins}`);
		expect(r.out).toContain(
			"add other names to /etc/neo/neo.env (NEO_ORIGINS), then `systemctl restart neo`",
		);
		expect(r.out).toMatch(/verify: \d+ passed, 0 failed/);
		// The terminal key: only its fingerprint is shown, never a private key.
		expect(r.out).toMatch(/neod logs in as user with the key SHA256:\S+/);
		expect(r.out).not.toContain("PRIVATE KEY");
		// The recovery code is on the terminal only, not in the service log; the server mints no token itself.
		const journal = sh("journalctl -u neo.service --no-pager");
		expect(journal).not.toContain(RECOVERY.exec(r.out)?.[0] ?? "x");
		expect(journal).not.toContain(firstToken);
		expect(journal).toMatch(/No owner yet: run .*neo setup-token/);
		// The first install on a pristine target also downloads and installs every package (libvirt, qemu, Docker, ...): it took
		// 315 s on a new dev target with Docker busy elsewhere, so 5 min was too tight. Later installs of the file take under a minute.
	}, 900_000);

	it("verify.sh passes", () => {
		const r = run(["bash", `${remote}/a/neo/install/verify.sh`]);
		expect(r.status, r.out).toBe(0);
		expect(r.out).not.toContain("FAIL");
		expect(r.out).toContain("PASS  neo.env: the terminal feature is on");
		expect(r.out).toContain(
			"PASS  terminal: node-pty loads under the bundled Node as neo",
		);
	});

	// Storage order M3 (docs/storage-order.md): the login user's own folders, made by that user, and no new legacy /srv folders.
	it("the login user's home folders are made as that user, ~/.neo is private, and no legacy /srv folder is made", () => {
		const lines = sh(
			"stat -c '%n %U:%G %a' /home/user/Documents /home/user/Downloads /home/user/Pictures /home/user/.neo /home/user/.neo/deploy /home/user/.neo/logs /home/user/.neo/uploads",
		)
			.trim()
			.split("\n");
		expect(lines.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual(
			[
				"Documents",
				"Downloads",
				"Pictures",
				".neo",
				".neo/deploy",
				".neo/logs",
				".neo/uploads",
			].map((name) => `/home/user/${name} user:user`),
		);
		for (const line of lines.slice(3)) expect(line.endsWith(" 700")).toBe(true);
		// Folders that were not there before the install are still not there (a long-lived dev target may have kept some).
		for (const path of legacyAbsent) {
			expect(run(["test", "-e", path]).status, path).not.toBe(0);
		}
	});

	it("the tidy, run as the login user, keeps the newest 3 deploys and drops old logs, on a real Debian", () => {
		const deploy = "/home/user/.neo/deploy";
		const logs = "/home/user/.neo/logs";
		for (let i = 1; i <= 5; i++) {
			ok(["mkdir", "-p", `${deploy}/neo-${i}/neo`], "user");
			ok(["touch", "-d", `${20 - i} days ago`, `${deploy}/neo-${i}`], "user");
		}
		// Somebody else's entry (only root can make one) and a link out of the folder are not touched.
		sh(
			`mkdir -p ${deploy}/neo-foreign && chown 4242:4242 ${deploy}/neo-foreign && touch -d '90 days ago' ${deploy}/neo-foreign`,
		);
		ok(["ln", "-s", "/var/tmp", `${deploy}/neo-link`], "user");
		ok(["touch", "-d", "40 days ago", `${logs}/old.log`], "user");
		ok(["touch", `${logs}/new.log`], "user");
		const tidy = `setsid --wait runuser -u user -- bash -s -- /home/user ${deploy}/neo-5/neo < ${remote}/a/neo/install/tools/home-tidy.sh`;
		const r = run(["bash", "-c", tidy]);
		expect(r.status, r.err).toBe(0);
		const left = sh(`ls -A ${deploy}`).trim().split("\n").sort();
		expect(left).toEqual([
			"neo-3",
			"neo-4",
			"neo-5",
			"neo-foreign",
			"neo-link",
		]);
		expect(sh(`ls -A ${logs}`).trim()).toBe("new.log");
		sh(`rm -rf ${deploy}/neo-* ${logs}/*`);
	});

	it("writes neo.env as specified and keeps the secrets private", () => {
		const env = sh("cat /etc/neo/neo.env");
		for (const line of [
			"NEO_HOST=real",
			"NEO_DB=/var/lib/neo/neo.db",
			"NEO_PORT=8080",
			"NEO_BIND=0.0.0.0",
			`NEO_FEATURES=${DEFAULT_FEATURES}`,
			`NEO_FEATURES_OFFERED=${DEFAULT_FEATURES}`,
			// Needed before the first start: main.ts refuses NEO_HOST=real without it.
			"NEO_LOGIN_USER=user",
			"NEO_WEB_DIST=/opt/neo/current/web",
		]) {
			expect(env.split("\n")).toContain(line);
		}
		const origins = /^NEO_ORIGINS=(.*)$/m.exec(env)?.[1]?.split(",") ?? [];
		expect(origins).toContain("http://localhost:8080");
		expect(origins).toContain(`http://${container}:8080`);
		expect(origins.length).toBe(3);
		expect(
			sh(
				"stat -c '%a %U:%G' /etc/neo/neo.env /var/lib/neo/secret.key /var/lib/neo/neo.db",
			).trim(),
		).toBe("640 root:neo\n600 neo:neo\n600 neo:neo");
	});

	it("the web app is served from the release", () => {
		const html = ok(["curl", "-fsS", "http://127.0.0.1:8080/"]);
		expect(html).toContain("<div id=");
	});

	it("the sandbox is in force for the running process", () => {
		const pid = mainPid();
		const mounts = sh(`cat /proc/${pid}/mountinfo`);
		// ProtectSystem=strict: the whole tree is read-only except ReadWritePaths (here seen from the unit's mount namespace).
		expect(mounts).toMatch(/^\d+ \d+ \S+ \S+ \/ ro\b/m);
		expect(mounts).toMatch(/^\d+ \d+ \S+ \S+ \/var\/lib\/neo rw\b/m);
		expect(
			run(["nsenter", "-t", pid, "-m", "touch", "/etc/x"]).status,
		).not.toBe(0);
		expect(
			run(["nsenter", "-t", pid, "-m", "touch", "/opt/neo/x"]).status,
		).not.toBe(0);
		expect(
			run(["nsenter", "-t", pid, "-m", "touch", "/var/lib/neo/.w"]).status,
		).toBe(0);
		run(["rm", "-f", "/var/lib/neo/.w"]);
		const status = sh(`cat /proc/${pid}/status`);
		expect(status).toMatch(/NoNewPrivs:\s+1/);
		expect(status).toMatch(/CapBnd:\s+0+\n/);
		expect(status).toMatch(/Seccomp:\s+2/);
		// ProtectHome=yes: /home looks empty from inside.
		expect(sh(`nsenter -t ${pid} -m ls /home | wc -l`).trim()).toBe("0");
		// ProtectProc=invisible hides other users' processes; PrivateDevices=yes keeps the pty devices.
		expect(mounts).toMatch(/^\d+ \d+ \S+ \S+ \/proc .*hidepid=invisible$/m);
		const dev = sh(`nsenter -t ${pid} -m ls /dev`).split("\n");
		expect(dev).toEqual(expect.arrayContaining(["ptmx", "pts", "null"]));
		// The metrics read /proc from inside the sandbox.
		expect(sh(`nsenter -t ${pid} -m head -c 3 /proc/stat`)).toBe("cpu");
	});

	it("a second run changes nothing and issues a replacement setup link while there is no owner", () => {
		const keys = [
			"/var/lib/neo/secret.key",
			"/var/lib/neo/secret.key.recovery",
			"/etc/neo/neo.env",
			"/etc/systemd/system/neo.service",
		];
		const before = keys.map(sha);
		const inode = sh("stat -c %i /var/lib/neo/neo.db");
		const pid = mainPid();
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(keys.map(sha)).toEqual(before);
		expect(sh("stat -c %i /var/lib/neo/neo.db")).toBe(inode);
		expect(mainPid()).toBe(pid);
		expect(r.out).not.toMatch(RECOVERY);
		const url = SETUP_URL.exec(r.out);
		expect(url).not.toBeNull();
		// Only the newest link works.
		const old = trpc("auth.setup", { token: firstToken, password: PASSWORD });
		expect(old.status).toBeGreaterThanOrEqual(400);
		firstToken = url?.[1] ?? "";
		tokens.push(firstToken);
		// Open the link as the owner's browser would; the request line must not leak the token into the log.
		const page = ok([
			"curl",
			"-fsS",
			`http://127.0.0.1:8080/setup?token=${firstToken}`,
		]);
		expect(page).toContain("<div id=");
		// A restart before setup keeps the printed link valid: the server mints no token of its own.
		ok(["systemctl", "restart", "neo.service"]);
		sh(
			"for i in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8080/healthz && exit 0; sleep 1; done; exit 1",
		);
	}, 300_000);

	it("the setup link works end to end, then login works", () => {
		const wrongOrigin = trpc(
			"auth.setup",
			{ token: firstToken, password: PASSWORD },
			"http://evil.example:8080",
		);
		expect(wrongOrigin.status).toBe(403);
		const setup = trpc("auth.setup", { token: firstToken, password: PASSWORD });
		expect(setup.status, setup.text).toBe(200);
		expect(setup.text).toContain('"ok":true');
		// The token is spent.
		expect(
			trpc("auth.setup", { token: firstToken, password: PASSWORD }).status,
		).toBeGreaterThanOrEqual(400);
		({ cookie } = loginOnTarget(PASSWORD));
		expect(cookie).not.toBe("");
		const me = ok([
			"curl",
			"-fsS",
			"-H",
			`cookie: ${cookie}`,
			"http://127.0.0.1:8080/trpc/host.info",
		]);
		expect(me).toContain('"result"');
	});

	it("fresh install enables the machines features", () => {
		const env = sh("cat /etc/neo/neo.env").split("\n");
		expect(env).toContain(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		// The running service serves them: the Machines tab is in the feature list the web app reads.
		const listed = ok([
			"curl",
			"-fsS",
			"-H",
			`cookie: ${cookie}`,
			"http://127.0.0.1:8080/trpc/features.list",
		]);
		for (const feature of DEFAULT_FEATURES.split(","))
			expect(listed, feature).toContain(`"${feature}"`);
		const verify = run(["bash", `${remote}/a/neo/install/verify.sh`]);
		expect(verify.out).toContain("PASS  neo.env: the machines feature is on");
	});

	it("the live metrics subscription delivers samples under the sandbox", () => {
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "metrics-live.mjs"),
			`${container}:/var/tmp/metrics-live.mjs`,
		]);
		copyTrpcWs("/var/tmp");
		const r = run([
			"env",
			`NEO_COOKIE=${cookie}`,
			"/opt/neo/node/bin/node",
			"/var/tmp/metrics-live.mjs",
		]);
		run(["rm", "-f", "/var/tmp/metrics-live.mjs", "/var/tmp/trpc-ws.mjs"]);
		expect(r.err).toBe("");
		expect(r.out.trim()).toBe("delta");
	}, 60_000);

	it("no setup token and no query string ever reaches the service log", () => {
		// Only this suite's own install and requests: older entries in a long-lived container are not ours.
		const journal = sh(
			`journalctl -u neo.service --since "${installedAt}" --no-pager`,
		);
		expect(tokens).toHaveLength(2);
		for (const token of tokens) expect(journal).not.toContain(token);
		expect(journal).not.toMatch(/token=[A-Za-z0-9_-]{10,}/);
		// The opened link is there as a path only.
		expect(journal).toContain('"url":"/setup"');
	});

	it("once an owner exists, no run mints a token or prints a recovery code", () => {
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(r.out).not.toMatch(SETUP_URL);
		expect(r.out).not.toMatch(RECOVERY);
		const cli = run(["neo", "setup-token"]);
		expect(cli.status).not.toBe(0);
		expect(cli.out).toBe("");
		expect(cli.err).toMatch(/owner already exists/);
	}, 120_000);

	it("keeps an existing neo.env, adds only the keys that are missing, and restarts", () => {
		sh(
			"sed -i '/^NEO_FEATURES=/d' /etc/neo/neo.env && echo 'NEO_COOKIE_SECURE=auto' >> /etc/neo/neo.env",
		);
		const before = sh("grep -v '^NEO_FEATURES=' /etc/neo/neo.env");
		const pid = mainPid();
		const r = install(`${remote}/a`, "--port", "9999", "--bind", "127.0.0.1");
		expect(r.status, r.err).toBe(0);
		// The flags lose against the file, and the log says so.
		expect(r.err).toMatch(/NEO_PORT stays 8080 .* --port asked for 9999/);
		expect(r.err).toMatch(
			/NEO_BIND stays 0\.0\.0\.0 .* --bind asked for 127\.0\.0\.1/,
		);
		const after = sh("cat /etc/neo/neo.env");
		expect(after.startsWith(before)).toBe(true);
		expect(after).toContain(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		expect(after).toMatch(/^NEO_PORT=8080$/m);
		expect(mainPid()).not.toBe(pid);
	}, 300_000);

	it("the phase 1 default features are migrated, a custom value is kept", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		setFeatures("home,terminal,settings");
		let r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		for (const mine of [
			"home,terminal,settings,machines",
			"home,terminal,settings,docker",
			DEFAULT_FEATURES.replace(",terminal.vms", ""),
		]) {
			setFeatures(mine);
			r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		// Leave the default behind for the tests after this one, in the file and in the running server: an install that adds
		// `desktop` to an owner's list restarts neo, one that changes nothing does not, so the server may still run the last list.
		setFeatures(DEFAULT_FEATURES);
		ok(["systemctl", "restart", "neo.service"]);
		sh(
			"for i in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8080/healthz && exit 0; sleep 1; done; exit 1",
		);
	}, 900_000);

	it("fresh install enables the docker features (3.N)", () => {
		const env = sh("cat /etc/neo/neo.env").split("\n");
		expect(env).toContain(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		const listed = ok([
			"curl",
			"-fsS",
			"-H",
			`cookie: ${cookie}`,
			"http://127.0.0.1:8080/trpc/features.list",
		]);
		for (const feature of DOCKER_FEATURES)
			expect(listed, feature).toContain(`"${feature}"`);
		const verify = run(["bash", `${remote}/a/neo/install/verify.sh`]);
		expect(verify.out).toContain("PASS  neo.env: the docker features are on");
	});

	it("2c's default features are migrated, a custom value is kept (3.N)", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		setFeatures(TWOC_FEATURES);
		let r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		// Not exactly 2c's list: the owner's, so Docker is not switched on behind their back (one more, one less, another order).
		for (const mine of [
			`${TWOC_FEATURES},docker`,
			without(TWOC_FEATURES, ["machines.qemu-log"]),
			TWOC_FEATURES.split(",").reverse().join(","),
			without(DEFAULT_FEATURES, ["docker.tunnel"]),
		]) {
			setFeatures(mine);
			r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		setFeatures(DEFAULT_FEATURES);
	}, 900_000);

	it("phase 3's default features are migrated to the one with the Desktop view, a custom value is kept (M7)", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		setFeatures(PHASE3_FEATURES);
		let r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		// The owner's own lists stay as they are: one more, one less, another order, only one of the two Desktop names.
		for (const mine of [
			`${PHASE3_FEATURES},desktop`,
			without(PHASE3_FEATURES, ["docker.tunnel"]),
			PHASE3_FEATURES.split(",").reverse().join(","),
			without(DEFAULT_FEATURES, ["desktop.services"]),
		]) {
			setFeatures(mine);
			r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		// The server accepts the new default (a feature it does not know would stop it).
		setFeatures(PHASE3_FEATURES);
		r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(sh("systemctl is-active neo.service").trim()).toBe("active");
		setFeatures(DEFAULT_FEATURES);
	}, 900_000);

	it("the Assistant era's default is migrated to the one with the saved ssh servers, a custom value is kept", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		setFeatures(ASSISTANT_FEATURES);
		let r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		// The owner's own lists stay as they are: one more, one less, another order.
		for (const mine of [
			`${ASSISTANT_FEATURES},vscode`,
			without(ASSISTANT_FEATURES, ["docker.tunnel"]),
			ASSISTANT_FEATURES.split(",").reverse().join(","),
		]) {
			setFeatures(mine);
			r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		// What that era wrote with --no-nas is migrated by the same flag.
		setFeatures(without(ASSISTANT_FEATURES, NAS_FEATURES));
		r = install(`${remote}/a`, "--no-nas");
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(
			`NEO_FEATURES=${without(DEFAULT_FEATURES, NAS_FEATURES)}`,
		);
		setFeatures(DEFAULT_FEATURES);
		r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
	}, 900_000);

	it("the phase 2 default is migrated to the 2c default, a custom value is kept (2c.NUC)", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		setFeatures(PHASE2_FEATURES);
		let r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		// Not exactly the phase 2 list: the owner's, so it stays (one more, one less, another order).
		for (const mine of [
			`${PHASE2_FEATURES},machines.qemu-log`,
			PHASE2_FEATURES.replace("home,", ""),
			PHASE2_FEATURES.split(",").reverse().join(","),
		]) {
			setFeatures(mine);
			r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		setFeatures(DEFAULT_FEATURES);
	}, 900_000);

	it("--skip-gateway and --no-nas leave their features out of the default they migrate to (2c.NUC)", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		for (const [flags, left] of [
			[["--skip-gateway"], without(DEFAULT_FEATURES, GATEWAY_FEATURES)],
			[["--no-nas"], without(DEFAULT_FEATURES, NAS_FEATURES)],
			[
				["--skip-gateway", "--no-nas"],
				without(DEFAULT_FEATURES, [...GATEWAY_FEATURES, ...NAS_FEATURES]),
			],
			// 3.N: Docker's parts follow the flags that take away what they need.
			[["--no-cloudflared"], without(DEFAULT_FEATURES, ["docker.tunnel"])],
			[["--no-docker"], without(DEFAULT_FEATURES, DOCKER_FEATURES)],
		] as const) {
			setFeatures(PHASE2_FEATURES);
			const r = install(`${remote}/a`, ...flags);
			expect(r.status, `${flags.join(" ")}: ${r.err}`).toBe(0);
			expect(features(), flags.join(" ")).toBe(`NEO_FEATURES=${left}`);
		}
		// The server accepted every one of them (a feature it does not know would stop it).
		expect(sh("systemctl is-active neo.service").trim()).toBe("active");
		setFeatures(DEFAULT_FEATURES);
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
	}, 1_800_000);

	it("--no-nas leaves docker.nas and docker.backups out, 2c's flag variants migrate too (3.N)", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		// What a 2c install with --no-nas wrote is its default without the NAS names: the same flag now gives the 3.N default without them.
		setFeatures(without(TWOC_FEATURES, NAS_FEATURES));
		const r = install(`${remote}/a`, "--no-nas");
		expect(r.status, r.err).toBe(0);
		const left = features();
		expect(left).toBe(
			`NEO_FEATURES=${without(DEFAULT_FEATURES, NAS_FEATURES)}`,
		);
		expect(left).not.toContain("docker.nas");
		expect(left).not.toContain("docker.backups");
		expect(left).toContain("docker.git");
		setFeatures(DEFAULT_FEATURES);
		const again = install(`${remote}/a`);
		expect(again.status, again.err).toBe(0);
	}, 900_000);

	it("a local virtio-win iso with a wrong hash is refused before anything changes (2c.NUC)", () => {
		const pid = mainPid();
		const bad = "/var/tmp/neo-virtio-wrong.iso";
		sh(`printf 'not the driver iso' > ${bad}`);
		try {
			const wrong = install(`${remote}/a`, "--virtio-win-iso", bad);
			expect(wrong.status).not.toBe(0);
			expect(wrong.err).toContain(
				"does not match the pinned SHA-256 of virtio-win-0.1.266.iso",
			);
			expect(wrong.err).toContain("nothing was installed");
			for (const args of [
				["--virtio-win-iso", "relative.iso"],
				["--virtio-win-iso", "/var/tmp/neo-no-such-file.iso"],
				["--virtio-win-iso", bad, "--no-virtio-win"],
				["--virtio-win-iso"],
			]) {
				const r = install(`${remote}/a`, ...args);
				expect(r.status, args.join(" ")).not.toBe(0);
				expect(r.err, args.join(" ")).toMatch(/--virtio-win-iso|Usage/);
			}
			// Nothing ran: the service was not restarted and no stage output came.
			expect(mainPid()).toBe(pid);
			expect(wrong.out).not.toContain("==>");
		} finally {
			run(["rm", "-f", bad]);
		}
	}, 300_000);

	it("migrates NEO_FEATURES only from the old defaults, never an owner's value", () => {
		const features = () => sh("grep '^NEO_FEATURES=' /etc/neo/neo.env").trim();
		const setFeatures = (value: string) =>
			sh(
				`sed -i '/^NEO_FEATURES/d' /etc/neo/neo.env && echo 'NEO_FEATURES=${value}' >> /etc/neo/neo.env`,
			);
		for (const mine of ["home,docker", "terminal", "home,", "settings,home"]) {
			setFeatures(mine);
			const r = install(`${remote}/a`);
			expect(r.status, r.err).toBe(0);
			expect(features()).toBe(`NEO_FEATURES=${upgraded(mine)}`);
		}
		setFeatures("home");
		const pid = mainPid();
		const r = install(`${remote}/a`);
		expect(r.status, r.err).toBe(0);
		expect(features()).toBe(`NEO_FEATURES=${DEFAULT_FEATURES}`);
		expect(mainPid()).not.toBe(pid);
	}, 600_000);

	it("an upgrade swaps current, restarts, and keeps the data", () => {
		const key = sha("/var/lib/neo/secret.key");
		const pid = mainPid();
		const r = install(`${remote}/b`);
		expect(r.status, r.err).toBe(0);
		expect(sh("readlink /opt/neo/current").trim()).toBe(`releases/${version2}`);
		expect(sh("ls /opt/neo/releases").split("\n")).toEqual(
			expect.arrayContaining([version, version2]),
		);
		expect(mainPid()).not.toBe(pid);
		expect(sha("/var/lib/neo/secret.key")).toBe(key);
		expect(ok(["curl", "-fsS", "http://127.0.0.1:8080/healthz"])).toContain(
			`"version":"${version2}"`,
		);
		expect(r.out).not.toMatch(RECOVERY);
		expect(r.out).not.toMatch(SETUP_URL);
		// The password still works after the upgrade (a new device signs in and is approved, as everywhere else).
		expect(loginOnTarget(PASSWORD).cookie).not.toBe("");
		const v = run(["bash", `${remote}/b/neo/install/verify.sh`]);
		expect(v.status, v.out).toBe(0);
		// The old server is stopped before current moves (and started again by the last stage).
		expect(r.out).toMatch(/stopping neo\.service before switching to release/);

		// The database as the old release left it is copied first: private, owned by neo, readable as a database.
		const copies = sh("ls /var/lib/neo/backup-pre-upgrade").trim().split("\n");
		expect(copies).toHaveLength(1);
		expect(copies[0]).toMatch(
			new RegExp(`^\\d{8}T\\d{6}Z-${version.replaceAll(".", "\\.")}$`),
		);
		const copy = `/var/lib/neo/backup-pre-upgrade/${copies[0]}`;
		expect(
			sh(`stat -c '%a %U:%G' /var/lib/neo/backup-pre-upgrade ${copy}`).trim(),
		).toBe("700 neo:neo\n700 neo:neo");
		expect(sh(`stat -c '%a %U:%G' ${copy}/neo.db`).trim()).toBe("600 neo:neo");
		const tables = ok([
			"/opt/neo/node/bin/node",
			"--no-warnings",
			"-e",
			`const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('${copy}/neo.db',{readOnly:true});console.log(db.prepare("select count(*) as n from sqlite_master where type='table'").get().n)`,
		]);
		expect(Number(tables.trim())).toBeGreaterThan(5);
		// Every file in it (neo.db, and -wal/-shm when the server left them) is 0600 and neo's.
		expect(
			sh(`find ${copy} -type f \\( ! -perm 0600 -o ! -user neo \\)`).trim(),
		).toBe("");
	}, 300_000);

	it("keeps the last 3 releases and never prunes the one current points to", () => {
		const releases = () =>
			sh("ls /opt/neo/releases").split("\n").filter(Boolean).sort();
		// Two more releases, made from release b in the container: another VERSION and package version each.
		const extra = ["x3", "x4"].map((name) => `${version}-${name}`);
		for (const v of extra) {
			sh(
				`cp -a ${remote}/b ${remote}/${v} && echo ${v} > ${remote}/${v}/neo/VERSION && sed -i 's/"version":"[^"]*"/"version":"${v}"/' ${remote}/${v}/neo/app/package.json`,
			);
			const r = install(`${remote}/${v}`);
			expect(r.status, r.err).toBe(0);
			expect(sh("readlink /opt/neo/current").trim()).toBe(`releases/${v}`);
		}
		// a was installed first: it is the one that goes.
		expect(releases()).toEqual([version2, ...extra].sort());

		// A 4th release exists and the one current points to has the oldest mtime: it is not pruned, whatever its age.
		const [, active] = extra;
		sh(`cp -a /opt/neo/releases/${active} /opt/neo/releases/${version}-x5`);
		sh(`touch -d '2000-01-01' /opt/neo/releases/${active}`);
		const again = install(`${remote}/${active}`);
		expect(again.status, again.err).toBe(0);
		expect(again.out).not.toMatch(/removing old release/);
		expect(releases()).toHaveLength(4);
		expect(sh("readlink /opt/neo/current").trim()).toBe(`releases/${active}`);

		// Back to release b for the tests that follow.
		sh(
			`rm -rf /opt/neo/releases/${version}-x5 ${remote}/${extra.join(` ${remote}/`)}`,
		);
		expect(install(`${remote}/b`).status).toBe(0);
		expect(sh("readlink /opt/neo/current").trim()).toBe(`releases/${version2}`);
		expect(releases()).toHaveLength(3);

		// Four swaps so far (a to b, b to x3, x3 to x4, x4 to b): the last 3 database copies stay, the oldest is gone.
		const copies = sh("ls /var/lib/neo/backup-pre-upgrade").trim().split("\n");
		expect(copies).toHaveLength(3);
		expect(copies.some((name) => name.endsWith(`-${version}`))).toBe(false);
	}, 900_000);

	it("verify.sh fails when something is wrong", () => {
		sh("chmod 0644 /var/lib/neo/secret.key");
		const r = run(["bash", `${remote}/b/neo/install/verify.sh`]);
		expect(r.status).not.toBe(0);
		expect(r.out).toMatch(/FAIL\s+secret.key is 0600/);
		sh("chmod 0600 /var/lib/neo/secret.key");
		expect(run(["bash", `${remote}/b/neo/install/verify.sh`]).status).toBe(0);
	});

	describe("terminal host stage", () => {
		const AUTH = "/home/user/.ssh/authorized_keys";
		const NEO_LINE =
			/^from="127\.0\.0\.1,::1",restrict,pty,port-forwarding ssh-ed25519 [A-Za-z0-9+/]+=* neo-terminal$/;
		const neoLines = () =>
			sh(`cat ${AUTH}`)
				.split("\n")
				.filter((l) => l.endsWith(" neo-terminal"));
		const otherLines = () =>
			sh(`cat ${AUTH}`)
				.split("\n")
				.filter((l) => l !== "" && !l.endsWith(" neo-terminal"));
		const keyFile = `/var/tmp/neo-test-key-${process.pid}`;

		afterAll(() => {
			run(["rm", "-f", keyFile]);
			run(["tmux", "-L", "neo", "kill-server"], "user");
			run(["bash", "-c", "userdel -r bob 2>/dev/null; true"]);
			// Back to user whatever a test left behind.
			run([
				"bash",
				`${remote}/b/neo/install/install.sh`,
				"--allow-tcg",
				"--skip-bridge",
				"--yes",
				"--login-user",
				"user",
			]);
			run(["bash", "-c", `sed -i '/ neo-test-extra$/d' ${AUTH}`]);
			// a full install.sh runs in this hook: 15 minutes, like the install calls of the tests
		}, 900_000);

		it("the authorized_keys line has exactly the restricted options, the files the right modes", () => {
			const lines = neoLines();
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatch(NEO_LINE);
			// The key the dev target itself uses to get in is untouched.
			expect(otherLines().some((l) => l.startsWith("ssh-ed25519 "))).toBe(true);
			expect(sh(`stat -c '%a %U:%G' /home/user/.ssh ${AUTH}`).trim()).toBe(
				"700 user:user\n600 user:user",
			);
			expect(sh("stat -c '%a %U:%G' /usr/share/neo/tmux.conf").trim()).toBe(
				"644 root:root",
			);
			expect(sh("cat /usr/share/neo/tmux.conf")).toBe(
				readFileSync(join(root, "install", "tmux.conf"), "utf8"),
			);
			expect(sh("cat /etc/neo/neo.env").split("\n")).toContain(
				"NEO_LOGIN_USER=user",
			);
			// The private half is in the database encrypted only. The running neod has the database there, so grep must say
			// "no match" (status 1, no message): a missing file or any other failure (status 2) is not an answer.
			expect(
				run([
					"bash",
					"-c",
					"grep -aq 'OPENSSH PRIVATE KEY' /var/lib/neo/neo.db*",
				]),
			).toEqual({ status: 1, out: "", err: "" });
		});

		it("a re-run keeps other lines, repairs a tampered neo line, and creates no second key", () => {
			const line = neoLines()[0];
			const key = ok(["neo", "keygen", "--default"]).split("\n")[0];
			expect(line).toBe(
				`from="127.0.0.1,::1",restrict,pty,port-forwarding ${key}`,
			);
			sh(
				`printf '%s\\n' 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderPlaceholderPlaceholder1234 neo-test-extra' '# a comment' >> ${AUTH}`,
			);
			const others = otherLines();
			const r = install(`${remote}/b`);
			expect(r.status, r.err).toBe(0);
			expect(neoLines()).toEqual([line]);
			expect(otherLines()).toEqual(others);

			// A neo line that was edited (wider than allowed) is put back, other lines still stay.
			sh(
				`sed -i 's/^from=.* ssh-ed25519 /ssh-ed25519 /' ${AUTH} && printf '%s\\n' ${JSON.stringify(`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEvilEvilEvilEvilEvilEvilEvilEvilEvil1 neo-terminal`)} >> ${AUTH}`,
			);
			expect(neoLines()).toHaveLength(2);
			expect(install(`${remote}/b`).status).toBe(0);
			expect(neoLines()).toEqual([line]);
			expect(otherLines()).toEqual(others);

			// The line of an older release (restrict,pty: no forwarding) is upgraded in place, once, and other lines stay.
			sh(`sed -i 's/,port-forwarding / /' ${AUTH}`);
			expect(neoLines()).toEqual([line.replace(",port-forwarding", "")]);
			expect(install(`${remote}/b`).status).toBe(0);
			expect(neoLines()).toEqual([line]);
			expect(otherLines()).toEqual(others);

			// And when nothing is wrong, nothing is rewritten.
			const hash = sha(AUTH);
			expect(install(`${remote}/b`).status).toBe(0);
			expect(sha(AUTH)).toBe(hash);
			expect(ok(["neo", "keygen", "--default"]).split("\n")[0]).toBe(key);
		}, 300_000);

		it("neo's key opens a restricted session that runs only in neo's own tmux", () => {
			// The key is decrypted only in the container, into a 0600 file that is deleted at the end of this test.
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", "decrypt-ssh-key.mjs"),
				`${container}:/var/tmp/decrypt-ssh-key.mjs`,
			]);
			sh(
				`umask 077; runuser -u neo -- /opt/neo/node/bin/node /var/tmp/decrypt-ssh-key.mjs > ${keyFile}; rm -f /var/tmp/decrypt-ssh-key.mjs; chown user:user ${keyFile}`,
			);
			expect(sh(`stat -c %a ${keyFile}`).trim()).toBe("600");
			const ssh = (...args: string[]) =>
				run(
					[
						"ssh",
						"-i",
						keyFile,
						"-o",
						"IdentitiesOnly=yes",
						"-o",
						"BatchMode=yes",
						"-o",
						"StrictHostKeyChecking=no",
						"-o",
						"UserKnownHostsFile=/dev/null",
						"-o",
						"LogLevel=ERROR",
						...args,
					],
					"user",
				);

			const start = ssh(
				"user@127.0.0.1",
				"tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -s t1 sleep 600",
			);
			expect(start.status, start.err).toBe(0);
			expect(run(["tmux", "-L", "neo", "ls"], "user").out).toMatch(/^t1:/m);
			// The owner's own tmux server is a different one and does not see it.
			expect(run(["tmux", "ls"], "user").out).not.toContain("t1");
			// neo's server runs with neo's config.
			expect(
				run(["tmux", "-L", "neo", "show-options", "-g", "status"], "user").out,
			).toBe("status off\n");

			// restrict still holds for everything but pty and port-forwarding: ~/.ssh/rc is not run for neo's key (no-user-rc).
			run(
				["bash", "-c", "printf 'touch /home/user/rc-ran\\n' > ~/.ssh/rc"],
				"user",
			);
			const withRc = ssh("user@127.0.0.1", "true");
			expect(withRc.status, withRc.err).toBe(0);
			expect(run(["test", "-e", "/home/user/rc-ran"], "user").status).not.toBe(
				0,
			);
			run(["rm", "-f", "/home/user/.ssh/rc", "/home/user/rc-ran"], "user");

			// port-forwarding: the line allows the forward (VS Code reaches its server through ssh -L). The server does not refuse
			// the connection through it; before the option was added `restrict` alone answered "administratively prohibited".
			const forward = run(
				[
					"bash",
					"-c",
					`ssh -i ${keyFile} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ` +
						`-L 127.0.0.1:19999:127.0.0.1:22 user@127.0.0.1 'sleep 4' 2>&1 & ` +
						"sleep 1.5; (exec 3<>/dev/tcp/127.0.0.1/19999; sleep 0.5) 2>/dev/null; wait",
				],
				"user",
			);
			expect(forward.out).not.toMatch(/administratively prohibited/);
			run(["rm", "-f", keyFile]);
		}, 60_000);

		it("an explicit --login-user moves the key to that user and removes the old line", () => {
			sh(
				"id bob >/dev/null 2>&1 || useradd --create-home --uid 1001 --shell /bin/bash bob",
			);
			const r = install(`${remote}/b`, "--login-user", "bob");
			expect(r.status, r.err).toBe(0);
			expect(sh("cat /etc/neo/neo.env").split("\n")).toContain(
				"NEO_LOGIN_USER=bob",
			);
			expect(
				sh("grep -c ' neo-terminal$' /home/bob/.ssh/authorized_keys").trim(),
			).toBe("1");
			expect(
				sh(
					"stat -c '%a %U:%G' /home/bob/.ssh /home/bob/.ssh/authorized_keys",
				).trim(),
			).toBe("700 bob:bob\n600 bob:bob");
			expect(neoLines()).toEqual([]);
			expect(otherLines().length).toBeGreaterThan(0);
			expect(run(["bash", `${remote}/b/neo/install/verify.sh`]).status).toBe(0);

			expect(install(`${remote}/b`, "--login-user", "user").status).toBe(0);
			expect(neoLines()).toHaveLength(1);
			expect(
				sh(
					"grep -c ' neo-terminal$' /home/bob/.ssh/authorized_keys || true",
				).trim(),
			).toBe("0");
		}, 300_000);

		it("refuses a login user that does not exist, is root or neo, and changes nothing", () => {
			const hash = sha(AUTH);
			for (const user of ["nosuchuser", "root", "neo", "Bad User"]) {
				const r = install(`${remote}/b`, "--login-user", user);
				expect(r.status, user).not.toBe(0);
				expect(r.err, user).toMatch(/login user/);
			}
			expect(sha(AUTH)).toBe(hash);
			expect(sh("cat /etc/neo/neo.env").split("\n")).toContain(
				"NEO_LOGIN_USER=user",
			);
		}, 300_000);

		it("verify.sh fails when the key line is widened", () => {
			sh(
				`cp -a ${AUTH} ${AUTH}.keep && sed -i 's/^from=[^ ]*,restrict,pty,port-forwarding /restrict,pty,port-forwarding /' ${AUTH}`,
			);
			const r = run(["bash", `${remote}/b/neo/install/verify.sh`]);
			expect(r.status).not.toBe(0);
			expect(r.out).toMatch(/FAIL\s+authorized_keys has one neod key/);
			sh(`mv ${AUTH}.keep ${AUTH}`);
			expect(run(["bash", `${remote}/b/neo/install/verify.sh`]).status).toBe(0);
		});
	});

	it("a fresh install with --bind 127.0.0.1 prints a loopback link and the ssh tunnel", () => {
		removeNeo();
		const r = install(`${remote}/a`, "--bind", "127.0.0.1");
		expect(r.status, r.err).toBe(0);
		expect(SETUP_URL.exec(r.out)?.[0]).toMatch(
			/^http:\/\/127\.0\.0\.1:8080\/setup\?token=/,
		);
		expect(r.out).toContain("ssh -L 8080:127.0.0.1:8080 user@");
		expect(sh("cat /etc/neo/neo.env").split("\n")).toContain(
			"NEO_BIND=127.0.0.1",
		);
		expect(r.out).toMatch(/NEO_ORIGINS=.*http:\/\/127\.0\.0\.1:8080/);
	}, 300_000);
});

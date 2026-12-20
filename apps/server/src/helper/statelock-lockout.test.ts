import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HELPER_OPS, helperOpTimeoutMs } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createLockoutModule,
	defaultLockoutDeps,
	LOCKOUT_MIN_DAYS,
	LOCKOUT_SSHD_TIMEOUT_MS,
	type LockoutDeps,
} from "./statelock-lockout.js";

// statelock.lockout.check: what would lock the owner out after the next reboot, read from the running host (review m8): the
// same questions as install/lib.sh state_lock_lockout_problems, asked once a few hours by neo so that Home hears of a certificate
// copy that silently stopped. READ-ONLY: it opens fixed files and runs `sshd -T` with an argv it builds itself.

const FIX = fileURLToPath(new URL("./__fixtures__/tls/", import.meta.url));
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummyDummyDummyDummyDummyDummyDummyDummy me@laptop";
const GOOD_SSHD = [
	"authorizedkeysfile /etc/ssh/authorized_keys/%u .ssh/authorized_keys",
	"pubkeyauthentication yes",
].join("\n");

let dir: string;
let sshdAnswers: Record<string, string>;
let calls: string[][];
let systemctlCalls: string[][];
let systemctlAnswer: (args: string[]) => { code: number; stdout: string };
let deps: LockoutDeps;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-lockout-"));
	mkdirSync(join(dir, "ssh"), { recursive: true });
	mkdirSync(join(dir, "tls"), { recursive: true });
	writeFileSync(join(dir, "ssh", "user"), `${KEY}\n`);
	copyFileSync(join(FIX, "panel.cert.pem"), join(dir, "tls", "cert.pem"));
	copyFileSync(join(FIX, "panel.test-key.pem"), join(dir, "tls", "key.pem"));
	writeFileSync(
		join(dir, "group"),
		"root:x:0:\nuser:x:1000:\nsshusers:x:1001:user\n",
	);
	writeFileSync(
		join(dir, "passwd"),
		"root:x:0:0::/root:/bin/bash\nuser:x:1000:1000::/home/user:/bin/bash\n",
	);
	sshdAnswers = {};
	calls = [];
	systemctlCalls = [];
	systemctlAnswer = () => ({ code: 0, stdout: "neo-unlocked.target\n" });
	deps = {
		sshAuthDir: join(dir, "ssh"),
		unlockTlsDir: join(dir, "tls"),
		groupFile: join(dir, "group"),
		passwdFile: join(dir, "passwd"),
		unitsList: join(dir, "units.list"),
		runSystemctl: async (args) => {
			systemctlCalls.push(args);
			return systemctlAnswer(args);
		},
		now: () => Date.now(),
		runSshd: async (args) => {
			calls.push(args);
			const addr = /addr=([0-9.]+)/.exec(args.join(" "))?.[1] ?? "";
			return { code: 0, stdout: sshdAnswers[addr] ?? GOOD_SSHD };
		},
	};
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = (addresses: string[] = ["192.168.1.20"], login = "user") =>
	createLockoutModule(deps).ops["statelock.lockout.check"]({
		login,
		addresses,
	});

describe("statelock.lockout.check", () => {
	test("a host that can be reached while locked has no problem", async () => {
		expect(await check()).toEqual({ problems: [] });
	});

	test("sshd is asked for the loopback address and every given address, with an argv the helper builds", async () => {
		await check(["192.168.1.20", "100.64.0.7"]);
		expect(calls).toEqual([
			// the port first: sshd's own settings, without Match criteria
			["-T"],
			[
				"-T",
				"-C",
				"user=user,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22",
			],
			[
				"-T",
				"-C",
				"user=user,host=localhost,addr=192.168.1.20,laddr=192.168.1.20,lport=22",
			],
			[
				"-T",
				"-C",
				"user=user,host=localhost,addr=100.64.0.7,laddr=100.64.0.7,lport=22",
			],
		]);
	});

	test("the Match criteria use the port sshd listens on, not 22 (E3b review 14, m3), and every listen port is judged", async () => {
		sshdAnswers[""] = `port 2222\nport 22\nport 2222\n${GOOD_SSHD}`;
		await check(["192.168.1.20"]);
		expect(calls.slice(1).map((c) => c[2])).toEqual([
			"user=user,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=2222",
			"user=user,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=22",
			"user=user,host=localhost,addr=192.168.1.20,laddr=192.168.1.20,lport=2222",
			"user=user,host=localhost,addr=192.168.1.20,laddr=192.168.1.20,lport=22",
		]);
	});

	test("a port that only ListenAddress host:port or [v6]:port names is judged too, a bare address names none (review 15, N7)", async () => {
		sshdAnswers[""] =
			`listenaddress 0.0.0.0:2222\nlistenaddress [::]:2200\nlistenaddress 0.0.0.0\nlistenaddress ::1\nlistenaddress 192.168.1.20:2222\n${GOOD_SSHD}`;
		await check(["192.168.1.20"]);
		const ports = calls
			.slice(1)
			.map((c) => /lport=(\d+)$/.exec(c[2] ?? "")?.[1]);
		expect([...new Set(ports)]).toEqual(["2222", "2200"]);
		expect(ports.filter((p) => p === "2222")).toHaveLength(2);
	});

	test("a Match LocalPort block that breaks the keys of the non-default port is a problem, named with the port", async () => {
		sshdAnswers[""] = "port 2222";
		deps.runSshd = async (args) => {
			calls.push(args);
			const bad = args.join(" ").includes("lport=2222");
			return {
				code: 0,
				stdout: args.includes("-C")
					? bad
						? "authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes"
						: GOOD_SSHD
					: "port 2222",
			};
		};
		const r = await check([]);
		expect(r.problems).toHaveLength(1);
		expect(r.problems[0]).toContain("(port 2222)");
	});

	test("without a port line (or when sshd -T fails) port 22 is used", async () => {
		const r = await check(["192.168.1.20"]);
		expect(r.problems).toEqual([]);
		expect(calls.slice(1).every((c) => c[2]?.endsWith("lport=22"))).toBe(true);
	});

	test("a Match Address block that overrides AuthorizedKeysFile for one address is named with that address", async () => {
		sshdAnswers["100.64.0.7"] =
			"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes";
		const r = await check(["192.168.1.20", "100.64.0.7"]);
		expect(r.problems).toHaveLength(1);
		expect(r.problems[0]).toContain("100.64.0.7");
		expect(r.problems[0]).toContain("/etc/ssh/authorized_keys/%u");
	});

	test("public key authentication off, an AllowUsers without the login and an AllowGroups without its groups are problems", async () => {
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD.replace("yes", "no")}`;
		expect((await check([])).problems.join("\n")).toContain(
			"public key authentication",
		);
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\nallowusers alice bob`;
		expect((await check([])).problems.join("\n")).toContain("AllowUsers");
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\nallowgroups wheel`;
		expect((await check([])).problems.join("\n")).toContain("AllowGroups");
		sshdAnswers["127.0.0.1"] =
			`${GOOD_SSHD}\nallowusers user@192.168.*\nallowgroups sshusers`;
		expect(await check([])).toEqual({ problems: [] });
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\nallowusers n* !user`;
		expect((await check([])).problems.join("\n")).toContain("AllowUsers");
	});

	test("DenyUsers, DenyGroups and an AuthenticationMethods that needs more than a key are problems (review 3, p9)", async () => {
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\ndenyusers user`;
		expect((await check([])).problems.join("\n")).toContain("DenyUsers");
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\ndenyusers root alice`;
		expect(await check([])).toEqual({ problems: [] });
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\ndenygroups sshusers`;
		expect((await check([])).problems.join("\n")).toContain("DenyGroups");
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\ndenygroups wheel`;
		expect(await check([])).toEqual({ problems: [] });
		sshdAnswers["127.0.0.1"] =
			`${GOOD_SSHD}\nauthenticationmethods publickey,keyboard-interactive`;
		expect((await check([])).problems.join("\n")).toContain(
			"AuthenticationMethods",
		);
		sshdAnswers["127.0.0.1"] =
			`${GOOD_SSHD}\nauthenticationmethods password publickey`;
		expect(await check([])).toEqual({ problems: [] });
		sshdAnswers["127.0.0.1"] = `${GOOD_SSHD}\nauthenticationmethods any`;
		expect(await check([])).toEqual({ problems: [] });
	});

	test("a missing, empty or key-less authorized_keys file is a problem", async () => {
		writeFileSync(join(dir, "ssh", "user"), "");
		expect((await check([])).problems.join("\n")).toContain("no key");
		writeFileSync(join(dir, "ssh", "user"), "just some text\n");
		expect((await check([])).problems.join("\n")).toContain("no key");
		rmSync(join(dir, "ssh", "user"));
		expect((await check([])).problems.join("\n")).toContain("no key");
		// options in front of a key are fine
		writeFileSync(join(dir, "ssh", "user"), `from="10.0.0.0/8" ${KEY}\n`);
		expect(await check([])).toEqual({ problems: [] });
	});

	test("no certificate, a key that does not belong to it, and a certificate that is about to expire are problems", async () => {
		rmSync(join(dir, "tls", "cert.pem"));
		expect((await check([])).problems.join("\n")).toContain("no certificate");
		copyFileSync(join(FIX, "panel.cert.pem"), join(dir, "tls", "cert.pem"));
		copyFileSync(
			join(FIX, "wildcard.test-key.pem"),
			join(dir, "tls", "key.pem"),
		);
		expect((await check([])).problems.join("\n")).toContain("does not belong");
		copyFileSync(join(FIX, "panel.test-key.pem"), join(dir, "tls", "key.pem"));
		// the same files, a clock a few days before they run out
		const { X509Certificate } = await import("node:crypto");
		const { readFileSync } = await import("node:fs");
		const until = Date.parse(
			new X509Certificate(readFileSync(join(FIX, "panel.cert.pem"))).validTo,
		);
		deps.now = () => until - (LOCKOUT_MIN_DAYS - 1) * 86_400_000;
		expect((await check([])).problems.join("\n")).toContain("expires");
		deps.now = () => until + 86_400_000;
		expect((await check([])).problems.join("\n")).toContain("has expired");
	});

	// review 3, p10: four sshd calls one after the other, 8 s each, did not fit the op's 20 s.
	test("sshd is asked for every address at once, each call capped at 4 s, so the whole op fits its timeout", async () => {
		let inFlight = 0;
		let most = 0;
		const release: Array<() => void> = [];
		deps.runSshd = (args) => {
			calls.push(args);
			// the one call for the listen ports comes first and alone (E3b review 14, m3)
			if (args.length === 1)
				return Promise.resolve({ code: 0, stdout: GOOD_SSHD });
			inFlight++;
			most = Math.max(most, inFlight);
			return new Promise((resolve) => {
				release.push(() => {
					inFlight--;
					resolve({ code: 0, stdout: GOOD_SSHD });
				});
			});
		};
		const pending = check(["192.168.1.20", "100.64.0.7", "10.0.0.2"]);
		await new Promise((r) => setTimeout(r, 10));
		expect(most).toBe(4);
		for (const r of release) r();
		expect(await pending).toEqual({ problems: [] });

		const seen: number[] = [];
		const timed = defaultLockoutDeps(async (o) => {
			seen.push(o.timeoutMs);
			return { code: 0, stdout: GOOD_SSHD };
		});
		await timed.runSshd(["-T"]);
		expect(seen).toEqual([LOCKOUT_SSHD_TIMEOUT_MS]);
		expect(LOCKOUT_SSHD_TIMEOUT_MS).toBeLessThanOrEqual(4000);
		// the calls run side by side: one cap plus the file reads stays well inside the op's timeout
		expect(LOCKOUT_SSHD_TIMEOUT_MS * 2).toBeLessThan(
			helperOpTimeoutMs("statelock.lockout.check") ?? 0,
		);
	});

	test("a failing sshd is a problem of its own (the settings could not be read), not a pass", async () => {
		deps.runSshd = async () => ({ code: 255, stdout: "" });
		const r = await check([]);
		expect(r.problems.join("\n")).toContain("sshd");
	});

	test("the answer never holds more than the schema allows: long lines are cut", async () => {
		sshdAnswers["127.0.0.1"] =
			`authorizedkeysfile ${"x".repeat(2000)}\npubkeyauthentication yes`;
		const r = await check([]);
		for (const p of r.problems) expect(p.length).toBeLessThanOrEqual(300);
		expect(() =>
			HELPER_OPS["statelock.lockout.check"].result.parse(r),
		).not.toThrow();
	});

	test("the arguments are checked: a login that is not a user name or an address that is not IPv4 is refused", () => {
		const { args } = HELPER_OPS["statelock.lockout.check"];
		expect(
			args.safeParse({ login: "user", addresses: ["10.0.0.1"] }).success,
		).toBe(true);
		for (const bad of [
			{ login: "../x", addresses: [] },
			{ login: "user;rm", addresses: [] },
			{ login: "user", addresses: ["10.0.0.1,addr=1"] },
			{ login: "user", addresses: ["fe80::1"] },
			{
				login: "user",
				addresses: ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"],
			},
			{ login: "user", addresses: [], extra: 1 },
		])
			expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
		expect(helperOpTimeoutMs("statelock.lockout.check")).toBeGreaterThan(0);
	});
});

describe("statelock.lockout.check: units that pull a listed unit in", () => {
	const list = (text: string) => writeFileSync(join(dir, "units.list"), text);

	test("no list on the host (not installed yet): nothing to compare, nothing asked", async () => {
		expect((await check()).problems).toEqual([]);
		expect(systemctlCalls).toEqual([]);
	});

	test("a dependent that is neither listed nor the unlock target is a problem, named with the unit it pulls in", async () => {
		list("# units\ndocker.service\nlibvirtd.service ondemand\n");
		systemctlAnswer = (args) =>
			args[0] === "list-dependencies" && args.at(-1) === "docker.service"
				? {
						code: 0,
						stdout:
							"docker.service\n● neo-unlocked.target\n● libvirtd.service\n● backup-helper.service\n",
					}
				: { code: 0, stdout: "neo-unlocked.target\n" };
		const { problems } = await check();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("backup-helper.service wants docker.service");
		expect(problems[0]).not.toContain("libvirtd.service wants");
		expect(problems[0]).toContain("units.list");
	});

	// Debian 13: nfs-utils.service is a dummy that rpc-statd-notify.service is PartOf; nothing starts it (E3b bug 8)
	test("a dependent that only has the listed unit as PartOf= is no problem; one that also Wants= it is", async () => {
		list("rpc-statd-notify.service\n");
		let wants = false;
		systemctlAnswer = (args) => {
			if (args[0] === "list-dependencies")
				return {
					code: 0,
					stdout: "rpc-statd-notify.service\n● nfs-utils.service\n",
				};
			if (args[0] === "show" && args.includes("PartOf"))
				return { code: 0, stdout: "nfs-utils.service\n" };
			if (args[0] === "show")
				return { code: 0, stdout: wants ? "rpc-statd-notify.service\n" : "\n" };
			return { code: 0, stdout: "" };
		};
		expect((await check()).problems).toEqual([]);
		wants = true;
		const { problems } = await check();
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(
			"nfs-utils.service wants rpc-statd-notify.service",
		);
	});

	test("units that are not installed are skipped, and only reads are run", async () => {
		list("docker.service\ngone.service\n");
		systemctlAnswer = (args) =>
			args[0] === "cat" && args.at(-1) === "gone.service"
				? { code: 1, stdout: "" }
				: { code: 0, stdout: "neo-unlocked.target\n" };
		expect((await check()).problems).toEqual([]);
		for (const c of systemctlCalls)
			expect(["cat", "show", "list-dependencies"]).toContain(c[0]);
		expect(
			systemctlCalls.some(
				(c) => c.at(-1) === "gone.service" && c[0] === "list-dependencies",
			),
		).toBe(false);
		// the unit name comes after `--`
		for (const c of systemctlCalls) expect(c.at(-2)).toBe("--");
	});

	test("a name in the list that is not a unit name is never given to systemctl", async () => {
		list("--now\n../../etc/passwd\nok.service\n");
		await check();
		expect(systemctlCalls.every((c) => c.at(-1) === "ok.service")).toBe(true);
	});

	test("many strays are counted, the answer stays within its limits", async () => {
		list("docker.service\n");
		systemctlAnswer = (args) =>
			args[0] === "list-dependencies"
				? {
						code: 0,
						stdout: ["a", "b", "c", "d", "e"]
							.map((n) => `${n}.service`)
							.join("\n"),
					}
				: { code: 0, stdout: "" };
		const { problems } = await check();
		expect(problems[0]).toContain("(+2 more)");
		expect(problems[0]?.length).toBeLessThanOrEqual(300);
	});
});

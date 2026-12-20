import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Harness } from "./conversion-fixture.js";
import { testKeys } from "./conversion-visit.js";

// install/tools/state-lock/readable-root.sh: what the readable root gets before the first locked boot, on the host that still runs normally
// (phase 1; MUST-PROVE items 24 and 18): the group, the folder of the lock page's certificate, the helper's drop-in, the ssh keys and the sshd
// line, the marker that makes neo copy the certificate, and the lockout check of install/lib.sh run for real against the fake root.

let h: Harness;
afterEach(() => h?.cleanup());

const NEO_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIneo neo-terminal";

function host(opts: { certificate?: boolean; keys?: boolean } = {}) {
	h = new Harness({ realReadableRoot: true });
	h.set("groups", "");
	const k = testKeys();
	if (opts.keys !== false)
		h.put("home/user/.ssh/authorized_keys", `${k.ssh.trim()}\n${NEO_KEY}\n`);
	if (opts.certificate) {
		h.put("etc/neo/unlock-tls/cert.pem", k.cert);
		h.put("etc/neo/unlock-tls/key.pem", k.key);
	}
	return h;
}

const prepare = (extra: string[] = []) =>
	h.run("readable-root.sh", [
		"prepare",
		"--login",
		"user",
		"--wait-minutes",
		"0",
		...extra,
	]);
const check = () => h.run("readable-root.sh", ["check", "--login", "user"]);

describe("readable-root.sh prepare", () => {
	test("makes the group, the certificate folder, the helper drop-in, the ssh keys, the sshd line and the marker", () => {
		host({ certificate: true });
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("groupadd")).toEqual(["groupadd --system neo-unlock"]);
		expect(existsSync(join(h.root, "etc/neo/unlock-tls"))).toBe(true);
		expect(
			readFileSync(
				join(
					h.root,
					"etc/systemd/system/neo-helper.service.d/60-neo-state-paths.conf",
				),
				"utf8",
			),
		).toContain("/etc/neo/unlock-tls");
		// neo's own terminal key is not copied
		const keys = readFileSync(
			join(h.root, "etc/ssh/authorized_keys/user"),
			"utf8",
		);
		expect(keys).toContain(testKeys().ssh.trim());
		expect(keys).not.toContain("neo-terminal");
		expect(
			statSync(join(h.root, "etc/ssh/authorized_keys/user")).mode & 0o777,
		).toBe(0o644);
		expect(
			readFileSync(
				join(h.root, "etc/ssh/sshd_config.d/50-neo-state.conf"),
				"utf8",
			),
		).toBe(
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u .ssh/authorized_keys\n",
		);
		expect(h.exists("etc/neo/unlock-cert.prepare")).toBe(true);
		// neo restarted once, to read the marker; the helper only try-restarted
		expect(
			h
				.callsOf("systemctl")
				.filter((c) => c === "systemctl restart neo.service"),
		).toHaveLength(1);
		expect(
			h
				.callsOf("systemctl")
				.some((c) => c === "systemctl try-restart neo-helper.service"),
		).toBe(true);
		expect(r.stdout).toContain("lockout check passes");
		expect(h.forbidden()).toEqual([]);
	});

	test("a second run changes nothing and restarts nothing", () => {
		host({ certificate: true });
		expect(prepare().status).toBe(0);
		const before = h.calls().length;
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		const after = h.calls().slice(before);
		expect(
			after.filter(
				(c) =>
					c.startsWith("systemctl restart") ||
					c.startsWith("systemctl try-restart") ||
					c.startsWith("systemctl daemon-reload"),
			),
		).toEqual([]);
		expect(after.filter((c) => c.startsWith("groupadd"))).toEqual([]);
	});

	test("an existing key file of the owner stays as it is", () => {
		host({ certificate: true });
		h.put("etc/ssh/authorized_keys/user", `${testKeys().ssh.trim()}\n# mine\n`);
		const r = prepare();
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("etc/ssh/authorized_keys/user")).toContain("# mine");
	});

	test("refuses when the login user has no key but neo's own: ssh would not work while locked", () => {
		host({ certificate: true, keys: false });
		h.put("home/user/.ssh/authorized_keys", `${NEO_KEY}\n`);
		const r = prepare();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("only neo's");
		expect(h.exists("etc/ssh/authorized_keys/user")).toBe(false);
	});

	test("says so when the certificate does not arrive, and does not pretend the lockout check passed", () => {
		host({ certificate: false });
		const r = prepare();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("no certificate copy");
		expect(r.stdout).not.toContain("lockout check passes");
	});

	test("takes a failing sshd -t drop-in back", () => {
		host({ certificate: true });
		h.set("sshd-t-rc", "1");
		const r = prepare();
		expect(r.status).not.toBe(0);
		expect(h.exists("etc/ssh/sshd_config.d/50-neo-state.conf")).toBe(false);
	});

	test("refuses on Darwin and as non-root", () => {
		host({ certificate: true });
		h.set("uname", "Darwin");
		expect(prepare().stderr).toContain("only on Linux");
		h.set("uname", "Linux");
		h.set("uid", "1000");
		expect(prepare().stderr).toContain("run as root");
	});
});

describe("readable-root.sh check", () => {
	test("passes with keys, sshd settings and a good certificate", () => {
		host({ certificate: true });
		expect(prepare().status).toBe(0);
		const r = check();
		expect(r.status, r.stderr).toBe(0);
	});

	test("names a root without cryptsetup (the opener runs it at every boot; final review M2)", () => {
		host({ certificate: true });
		expect(prepare().status).toBe(0);
		rmSync(join(h.root, "usr/sbin/cryptsetup"));
		const r = check();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cryptsetup is not installed on the root");
	});

	test("names a missing certificate and a missing key file", () => {
		host({ certificate: false });
		const r = check();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("no certificate yet");
		expect(r.stderr).toContain("is missing or empty");
	});

	test("names a certificate that expires within 7 days", () => {
		host({ certificate: true });
		expect(prepare().status).toBe(0);
		const dir = join(h.base, "short");
		mkdirSync(dir);
		const gen = spawnSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				join(dir, "k.pem"),
				"-out",
				join(dir, "c.pem"),
				"-days",
				"3",
				"-subj",
				"/CN=neo.example.org",
			],
			{ encoding: "utf8" },
		);
		expect(gen.status).toBe(0);
		writeFileSync(
			join(h.root, "etc/neo/unlock-tls/cert.pem"),
			readFileSync(join(dir, "c.pem")),
		);
		writeFileSync(
			join(h.root, "etc/neo/unlock-tls/key.pem"),
			readFileSync(join(dir, "k.pem")),
		);
		const r = check();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("expires within 7 days");
	});

	test("names an sshd that still reads the keys from the home folder", () => {
		host({ certificate: true });
		expect(prepare().status).toBe(0);
		h.set(
			"sshd-T",
			"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes",
		);
		const r = check();
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("not from /etc/ssh/authorized_keys/%u");
	});
});

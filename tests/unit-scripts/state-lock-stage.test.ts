import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// Stages 58 and 89 (the encrypted state volume) and state_lock_wire_units of install/lib.sh, run in a fake root against stand-in
// commands. Without /etc/neo/state-lock.conf they must do nothing at all: no systemctl call, no file.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");

/** Non-comment lines of a list file, each as [unit, flag]. */
const units = (): [string, string][] =>
	read("state-lock/units.list")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("#"))
		.map((l) => {
			const [u, f] = l.split(/\s+/);
			return [u as string, f ?? ""];
		});

// Two public keys from key pairs generated for this test only (ssh-keygen, private halves deleted); the lockout check runs ssh-keygen on the copied file.
const OWN_1 =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMIWfX4V2BtNtLMmvx+5FCKwugoUEoxl+O2xeaxnIR9a me@laptop";
const OWN_2 =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICF2yR7kGt6ryGCwiIwb4RH/l8cXdJ2i3JOwybYGkIjg me@phone";
const NEO_KEY =
	'from="127.0.0.1,::1",restrict,pty,port-forwarding ssh-ed25519 AAAAneo neo-terminal';

const STUBS = fileURLToPath(new URL("./bin/state-lock", import.meta.url));

let base: string;
/** Throwaway certificates for the lock page: valid 90 days, valid 3 days, and a second key that matches neither. */
const certs = {
	ok: { cert: "", key: "" },
	expiring: { cert: "", key: "" },
	other: { cert: "", key: "" },
};
function makeCert(name: keyof typeof certs, days: number) {
	const key = join(base, `${name}.key.pem`);
	const cert = join(base, `${name}.cert.pem`);
	const r = spawnSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			String(days),
			"-subj",
			"/CN=neo.test.example",
		],
		{ encoding: "utf8" },
	);
	if (r.status !== 0) throw new Error(`openssl req failed: ${r.stderr}`);
	certs[name] = {
		cert: readFileSync(cert, "utf8"),
		key: readFileSync(key, "utf8"),
	};
}
beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "neo-state-stage-"));
	makeCert("ok", 90);
	makeCert("expiring", 3);
	makeCert("other", 90);
});
afterAll(() => {
	rmSync(base, { recursive: true, force: true });
});

const PRELUDE = `. "$NEO_TEST_PRELUDE"`;
const PRELUDE_FILE = fileURLToPath(
	new URL("./state-lock-prelude.sh", import.meta.url),
);

interface Fixture {
	root: string;
	/** The stand-ins of mount, mountpoint, ... for binds.sh write their calls and the mount points here (outside the fake root). */
	stub: string;
	/** Run a script after the prelude; returns the process result and the recorded mutating calls. */
	run: (script: string) => ReturnType<typeof spawnSync> & { calls: string[] };
}

/** [kind, target] of the real bind list. */
const binds = (): [string, string][] =>
	read("state-lock/binds.list")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "" && !l.startsWith("#"))
		.map((l) => l.split(/\s+/) as [string, string]);

/**
 * A host that is ready for the lock by default: the login user user has real keys, sshd reads them, the lock page has a
 * certificate that is valid for 90 days and every bind target is bound. Options break one thing at a time.
 */
function fixture(
	opts: {
		configured?: boolean;
		missingUnits?: string[];
		fstab?: string;
		swapfile?: boolean;
		neoEnv?: boolean;
		/** The login user is user (NEO_LOGIN_USER in neo.env); default true. */
		login?: boolean;
		/** The login user comes from the LOGIN_USER variable of the installer instead of neo.env. */
		loginEnv?: boolean;
		/** The lines of user's ~/.ssh/authorized_keys; default one key and neo's terminal key; undefined: no file. */
		homeKeys?: string;
		existingRootKeys?: string;
		sshdFails?: boolean;
		/** What `sshd -T` prints instead of the effective setting that follows from the drop-in. */
		sshdEffective?: string;
		/** NEO_LAN_IP of neo.env and the Tailscale address: sshd -T is asked for them too (review m7). */
		lanIp?: string;
		tailscaleIp?: string;
		/** What `sshd -T -C addr=<address>` prints for one address (a Match Address block). */
		sshdEffectiveFor?: Record<string, string>;
		/** The groups of the login user (`id -nG user`). */
		groupsNuc?: string;
		/** The lock page's certificate; default ok. */
		cert?: "ok" | "none" | "expiring" | "mismatch";
		/** /usr/sbin/cryptsetup on the root (the opener runs it after every boot); default present. */
		cryptsetup?: boolean;
		/** Bind targets that are not bound, and have no source in the volume (a line new in binds.list). */
		unbound?: string[];
		/** Unbound targets that the volume's record lists (the volume lost their sources) instead of ones a newer release added. */
		lost?: boolean;
		/** Units that something else wants (what `systemctl list-dependencies --reverse` shows). */
		reverseDeps?: Record<string, string[]>;
	} = {},
): Fixture {
	const root = mkdtempSync(join(base, "root-"));
	const stub = mkdtempSync(join(base, "stub-"));
	const unbound = new Set(opts.unbound ?? []);
	writeFileSync(join(stub, "calls"), "");
	writeFileSync(
		join(stub, "mounts"),
		`${[
			`${root}/srv/neo-state`,
			...binds()
				.map(([, t]) => t)
				.filter((t) => !unbound.has(t))
				.map((t) => `${root}${t}`),
		].join("\n")}\n`,
	);
	mkdirSync(join(root, "srv/neo-state"), { recursive: true });
	writeFileSync(
		join(root, "srv/neo-state/binds.created"),
		`${binds()
			.map(([, t]) => t)
			.filter((t) => opts.lost || !unbound.has(t))
			.join("\n")}\n`,
	);
	for (const [kind, target] of binds()) {
		if (unbound.has(target)) continue;
		const src = join(root, "srv/neo-state/binds", target);
		mkdirSync(kind === "dir" ? src : join(src, ".."), { recursive: true });
		if (kind === "file") writeFileSync(src, "");
	}
	const put = (path: string, content: string) => {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
	mkdirSync(join(root, "etc/neo"), { recursive: true });
	mkdirSync(join(root, "enabled"), { recursive: true });
	mkdirSync(join(root, "active"), { recursive: true });
	if (opts.configured) put("etc/neo/state-lock.conf", "{}");
	if (opts.neoEnv !== false)
		put(
			"etc/neo/neo.env",
			`NEO_BIND=0.0.0.0\nNEO_PORT=8081\n${opts.login !== false && !opts.loginEnv ? "NEO_LOGIN_USER=user\n" : ""}${opts.lanIp ? `NEO_LAN_IP=${opts.lanIp}\n` : ""}`,
		);
	if (opts.tailscaleIp) put("tailscale-ip", `${opts.tailscaleIp}\n`);
	if (opts.groupsNuc) put("groups-nuc", `${opts.groupsNuc}\n`);
	for (const [addr, text] of Object.entries(opts.sshdEffectiveFor ?? {}))
		put(`sshd-effective-${addr}`, text);
	put("neo-groups", "neo neo-stacks docker\n");
	const missing = new Set(opts.missingUnits ?? []);
	const existing = units()
		.map(([u]) => u)
		.filter((u) => !missing.has(u));
	put("existing-units", `${existing.join("\n")}\n`);
	for (const [u, flag] of units()) {
		// Debian enables virtlogd.service and virtlockd.service itself (libvirt postinst); the other on-demand units have no [Install]
		if ((flag !== "ondemand" || u.startsWith("virt")) && !missing.has(u))
			put(`enabled/${u}`, "");
	}
	if (opts.fstab !== undefined) put("etc/fstab", opts.fstab);
	if (opts.swapfile) put("srv/neo-state/swapfile", "x");
	const homeKeys =
		"homeKeys" in opts ? opts.homeKeys : `${OWN_1}\n${NEO_KEY}\n`;
	if (homeKeys !== undefined) put("home/user/.ssh/authorized_keys", homeKeys);
	if (opts.existingRootKeys !== undefined)
		put("etc/ssh/authorized_keys/user", opts.existingRootKeys);
	if (opts.sshdFails) put("sshd-fails", "");
	if (opts.sshdEffective !== undefined)
		put("sshd-effective", opts.sshdEffective);
	if (opts.cryptsetup !== false) {
		put("usr/sbin/cryptsetup", "#!/bin/sh\n");
		chmodSync(join(root, "usr/sbin/cryptsetup"), 0o755);
	}
	const cert = opts.cert ?? "ok";
	if (cert !== "none") {
		const c = cert === "expiring" ? certs.expiring : certs.ok;
		put("etc/neo/unlock-tls/cert.pem", c.cert);
		put(
			"etc/neo/unlock-tls/key.pem",
			cert === "mismatch" ? certs.other.key : c.key,
		);
	}
	for (const [unit, deps] of Object.entries(opts.reverseDeps ?? {}))
		put(`reverse-deps/${unit}`, `${deps.join("\n")}\n`);
	return {
		root,
		stub,
		run(script) {
			const r = spawnSync(TEST_BASH, ["-c", `${PRELUDE}\n${script}`], {
				encoding: "utf8",
				env: {
					PATH: `${STUBS}:${process.env.PATH ?? ""}`,
					STUB_STATE: stub,
					NEO_TEST_INSTALL: INSTALL,
					NEO_TEST_PRELUDE: PRELUDE_FILE,
					NEO_TEST_ROOT: root,
					...(opts.loginEnv ? { LOGIN_USER: "user" } : {}),
				},
			});
			const calls = existsSync(join(root, "calls.log"))
				? readFileSync(join(root, "calls.log"), "utf8")
						.split("\n")
						.filter(Boolean)
				: [];
			return Object.assign(r, { calls });
		},
	};
}

const BOTH = `. "$HERE/stages/58-state-lock.sh"\n. "$HERE/stages/89-state-lock-units.sh"`;
const listing = (root: string): string[] => {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else out.push(p.slice(root.length));
		}
	};
	walk(root);
	return out.sort();
};

describe("without /etc/neo/state-lock.conf", () => {
	test("both stages do nothing: no systemctl call, no new file, and they say so", () => {
		const f = fixture({
			configured: false,
			fstab: "UUID=1 / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n",
		});
		const before = listing(f.root);
		const fstabBefore = readFileSync(join(f.root, "etc/fstab"), "utf8");
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stdout)).toContain("state lock not configured");
		expect(r.calls).toEqual([]);
		expect(listing(f.root).filter((p) => p !== "/calls.log")).toEqual(
			before.filter((p) => p !== "/calls.log"),
		);
		expect(readFileSync(join(f.root, "etc/fstab"), "utf8")).toBe(fstabBefore);
	});

	test("state_lock_ready is true (the installer's guard lets everything through)", () => {
		const f = fixture({ configured: false });
		expect(f.run("state_lock_ready").status).toBe(0);
	});

	test("verify.sh and the preflight stage call state_lock_ready/configured, which are dormant", () => {
		expect(read("stages/10-preflight.sh")).toContain("state_lock_ready");
		expect(read("verify.sh")).toContain("state_lock_configured");
	});
});

// What an upgrade's postinst does: `systemctl enable` makes the flag of the fake host and the link in multi-user.target.wants
function reenable(root: string, unit: string) {
	writeFileSync(join(root, "enabled", unit), "");
	mkdirSync(join(root, "etc/systemd/system/multi-user.target.wants"), {
		recursive: true,
	});
	writeFileSync(
		join(root, "etc/systemd/system/multi-user.target.wants", unit),
		"",
	);
}

describe("with the config", () => {
	test("stage 58 installs tools, units and the health drop-in and enables the lock units; it leaves the default target to stage 89 (review N2)", () => {
		const f = fixture({ configured: true });
		const r = f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		const lib = "usr/local/lib/neo/state-lock";
		expect(readFileSync(join(f.root, lib, "binds.sh"), "utf8")).toBe(
			read("state-lock/binds.sh"),
		);
		expect(readFileSync(join(f.root, lib, "binds.list"), "utf8")).toBe(
			read("state-lock/binds.list"),
		);
		expect(readFileSync(join(f.root, lib, "units.list"), "utf8")).toBe(
			read("state-lock/units.list"),
		);
		for (const u of [
			"neo-locked.target",
			"neo-unlocked.target",
			"neo-state-mount.service",
			"neo-state-binds.service",
			"neo-unlock-open.socket",
			"neo-unlock-open.service",
			"neo-unlock-web.service",
			"neo-dns-locked-lan.service",
			"neo-dns-locked-ts.service",
		]) {
			expect(
				readFileSync(join(f.root, "etc/systemd/system", u), "utf8"),
				u,
			).toBe(read(`units/${u}`));
		}
		// the panel's health URL (neo.env says 0.0.0.0:8081, so loopback) goes into a drop-in of the lock page
		expect(
			readFileSync(
				join(
					f.root,
					"etc/systemd/system/neo-unlock-web.service.d/50-neo-health.conf",
				),
				"utf8",
			),
		).toBe(
			"[Service]\nEnvironment=NEO_UNLOCK_HEALTH_URL=http://127.0.0.1:8081/healthz\n",
		);
		// the root helper may write the share units (tmpfs + volume) and the lock page's certificate, only with the lock
		expect(
			readFileSync(
				join(
					f.root,
					"etc/systemd/system/neo-helper.service.d/60-neo-state-paths.conf",
				),
				"utf8",
			),
		).toBe(read("state-lock/helper-dropin.conf"));
		// the real DNS units stop the locked instance themselves just before they bind port 53 (review N1)
		for (const mode of ["lan", "ts"]) {
			expect(
				readFileSync(
					join(
						f.root,
						`etc/systemd/system/neo-dns-${mode}.service.d/51-neo-dns-handover.conf`,
					),
					"utf8",
				),
				mode,
			).toBe(read(`state-lock/dns-handover-${mode}.conf`));
		}
		expect(existsSync(join(f.root, "etc/neo/unlock-tls"))).toBe(true);
		expect(r.calls).toEqual([
			"groupadd --system neo-unlock",
			"usermod -aG neo-unlock neo",
			"systemctl daemon-reload",
			"systemctl enable --quiet neo-unlock-open.socket",
			"systemctl enable --quiet neo-unlock-web.service",
			"systemctl enable --quiet neo-dns-locked-lan.service",
			"systemctl enable --quiet neo-dns-locked-ts.service",
			"systemctl start neo-unlock-open.socket",
			// ssh keys; the default target is stage 89
			"sshd -t",
			"systemctl reload ssh.service",
		]);
	});

	test("the unit files stage 58 installs are the readable-root.list of units/ (no unit is forgotten)", () => {
		const stage = read("lib.sh");
		const m = /^NEO_STATE_LOCK_UNITS="([^"]+)"$/m.exec(stage);
		const installed = (m?.[1] ?? "").split(/\s+/).sort();
		const readable = read("state-lock/readable-root.list")
			.split("\n")
			.map((l) => l.trim())
			.filter(
				(l) =>
					l !== "" &&
					!l.startsWith("#") &&
					// installed by their own stages (net, drives, the self-update), not by stage 58
					l !== "neo-net-boot-rollback.service" &&
					l !== "neo-hwcheck-boot.service" &&
					l !== "media-neo.mount",
			)
			.sort();
		expect(installed).toEqual(readable);
	});

	test("stage 89 gives every installed unit the drop-in, takes it out of multi-user.target and wants it from neo-unlocked.target", () => {
		const f = fixture({
			configured: true,
			missingUnits: ["neo-cloudflared.service", "docker.socket"],
		});
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		const dropin = read("state-lock/dropin.conf");
		for (const [u, flag] of units()) {
			const d = join(f.root, "etc/systemd/system", `${u}.d/50-neo-state.conf`);
			const wants = join(
				f.root,
				"etc/systemd/system/neo-unlocked.target.wants",
				u,
			);
			if (u === "neo-cloudflared.service" || u === "docker.socket") {
				expect(existsSync(d), `${u} is not installed: no drop-in`).toBe(false);
				expect(existsSync(wants)).toBe(false);
				continue;
			}
			expect(readFileSync(d, "utf8"), u).toBe(dropin);
			if (flag === "ondemand") {
				expect(existsSync(wants), `${u} is on demand: not wanted`).toBe(false);
				// enabled by Debian (virtlogd, virtlockd): taken out of multi-user.target, never wanted by the target; no [Install]: left alone
				if (u.startsWith("virt")) {
					expect(r.calls, u).toContain(`systemctl disable -- ${u}`);
					expect(
						existsSync(join(f.root, "enabled", u)),
						`${u} no longer enabled`,
					).toBe(false);
				} else expect(r.calls).not.toContain(`systemctl disable -- ${u}`);
			} else {
				expect(existsSync(wants), `${u} wanted by the target`).toBe(true);
				expect(r.calls, u).toContain(`systemctl disable -- ${u}`);
				expect(
					existsSync(join(f.root, "enabled", u)),
					`${u} no longer enabled`,
				).toBe(false);
			}
		}
		// the lock units are never wired into the unlocked target
		for (const u of ["neo-unlock-open.socket", "neo-unlock-web.service"]) {
			expect(
				existsSync(
					join(f.root, "etc/systemd/system/neo-unlocked.target.wants", u),
				),
			).toBe(false);
			expect(r.calls).not.toContain(`systemctl disable -- ${u}`);
		}
		expect(String(r.stdout)).toContain(
			"neo-cloudflared.service is not installed on this host, skipped",
		);
	});

	test("a unit file in the state `bad` is not installed: no drop-in, no add-wants (review 13, m-G)", () => {
		const f = fixture({ configured: true });
		writeFileSync(join(f.root, "bad-units"), "libvirtd.service\n");
		const r = f.run("state_lock_wire_units");
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stdout)).toContain(
			"libvirtd.service is not installed on this host, skipped",
		);
		expect(r.calls).not.toContain(
			"systemctl add-wants neo-unlocked.target libvirtd.service",
		);
		expect(
			existsSync(
				join(f.root, "etc/systemd/system/libvirtd.service.d/50-neo-state.conf"),
			),
		).toBe(false);
	});

	test("verify.sh and lib.sh ask rewire's question, not systemctl cat, whether a listed unit is installed (review 13, m-G)", () => {
		for (const file of ["verify.sh", "lib.sh"]) {
			const text = read(file);
			expect(text, file).not.toMatch(/systemctl cat -- "\$unit"/);
			expect(text, file).toContain("state_lock_unit_installed");
		}
		const f = fixture({ configured: true, missingUnits: ["docker.service"] });
		// a removed package with a drop-in left behind: not installed
		const dropin = join(
			f.root,
			"etc/systemd/system/docker.service.d/50-neo-state.conf",
		);
		mkdirSync(join(dropin, ".."), { recursive: true });
		writeFileSync(dropin, "leftover\n");
		const r = f.run(
			"state_lock_unit_installed docker.service || echo not-installed",
		);
		expect(String(r.stdout)).toContain("not-installed");
	});

	test("the dropin only requires the binds service; it names no stack, VM or share", () => {
		const text = read("state-lock/dropin.conf");
		const lines = text.split("\n").filter((l) => /^[A-Z]/.test(l));
		expect(lines).toEqual([
			"Requires=neo-state-binds.service",
			"After=neo-state-binds.service",
		]);
	});

	test("running both stages again changes nothing and makes no mutating systemctl call", () => {
		const f = fixture({ configured: true });
		expect(f.run(BOTH).status).toBe(0);
		const filesAfterFirst = listing(f.root).filter((p) => p !== "/calls.log");
		const contents = Object.fromEntries(
			filesAfterFirst.map((p) => [p, readFileSync(join(f.root, p), "utf8")]),
		);
		writeFileSync(join(f.root, "calls.log"), "");
		const second = f.run(BOTH);
		expect(second.status, String(second.stderr)).toBe(0);
		expect(second.calls).toEqual([]);
		const filesAfterSecond = listing(f.root).filter((p) => p !== "/calls.log");
		expect(filesAfterSecond).toEqual(filesAfterFirst);
		for (const p of filesAfterSecond)
			expect(readFileSync(join(f.root, p), "utf8"), p).toBe(contents[p]);
	});

	test("an upgrade that enabled the units again is put right by stage 89 only", () => {
		const f = fixture({ configured: true });
		f.run(BOTH);
		// the later stages ran `systemctl enable neo.service` and `docker.service` again
		for (const u of ["neo.service", "docker.service"]) reenable(f.root, u);
		writeFileSync(join(f.root, "calls.log"), "");
		const r = f.run('. "$HERE/stages/89-state-lock-units.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		// units.list order: docker.service comes before neo.service; `systemctl disable` takes every link, so the wants link is made again
		expect(r.calls).toEqual([
			"systemctl disable -- docker.service",
			"systemctl add-wants neo-unlocked.target docker.service",
			"systemctl disable -- neo.service",
			"systemctl add-wants neo-unlocked.target neo.service",
		]);
		// and the next run has nothing to do: the unit counts as enabled for systemd only through our own link (E3b bug 10)
		writeFileSync(join(f.root, "calls.log"), "");
		const again = f.run('. "$HERE/stages/89-state-lock-units.sh"');
		expect(again.status, String(again.stderr)).toBe(0);
		expect(again.calls).toEqual([]);
	});

	test("a new unit in units.list on an existing host gets its drop-in and wants at the next run", () => {
		const f = fixture({
			configured: true,
			missingUnits: ["neo-flows-marks.service"],
		});
		f.run(BOTH);
		const d = join(
			f.root,
			"etc/systemd/system/neo-flows-marks.service.d/50-neo-state.conf",
		);
		expect(existsSync(d)).toBe(false);
		// the stage that installs it ran; now it exists and is enabled
		writeFileSync(
			join(f.root, "existing-units"),
			`${readFileSync(join(f.root, "existing-units"), "utf8")}neo-flows-marks.service\n`,
		);
		writeFileSync(join(f.root, "enabled/neo-flows-marks.service"), "");
		f.run('. "$HERE/stages/89-state-lock-units.sh"');
		expect(existsSync(d)).toBe(true);
		expect(
			existsSync(
				join(
					f.root,
					"etc/systemd/system/neo-unlocked.target.wants/neo-flows-marks.service",
				),
			),
		).toBe(true);
	});

	test("neo.env missing: the lock page keeps its default health URL and the stage still finishes", () => {
		const f = fixture({ configured: true, neoEnv: false, loginEnv: true });
		const r = f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		expect(
			existsSync(
				join(
					f.root,
					"etc/systemd/system/neo-unlock-web.service.d/50-neo-health.conf",
				),
			),
		).toBe(false);
		expect(String(r.stderr)).toContain("default health URL");
	});

	test("verify and stage 10 refuse a locked host: state_lock_ready fails without binds.sh, passes with a working check", () => {
		const f = fixture({ configured: true });
		expect(f.run("state_lock_ready").status).not.toBe(0);
		// a stand-in binds.sh that says the targets are mounted
		const lib = join(f.root, "usr/local/lib/neo/state-lock");
		mkdirSync(lib, { recursive: true });
		writeFileSync(join(lib, "binds.sh"), '#!/bin/sh\n[ "$1" = check ]\n', {
			mode: 0o755,
		});
		expect(f.run("state_lock_ready").status).toBe(0);
		writeFileSync(join(lib, "binds.sh"), "#!/bin/sh\nexit 1\n", {
			mode: 0o755,
		});
		expect(f.run("state_lock_ready").status).not.toBe(0);
	});
});

describe("the swapfile line of /etc/fstab", () => {
	const FSTAB =
		"UUID=abc / ext4 errors=remount-ro 0 1\n/swapfile none swap sw 0 0\nUUID=def none swap sw 0 0\n/dev/sda3 none swap sw 0 0\n";

	test("a swapfile entry is commented out when the volume has its own swapfile; partitions stay", () => {
		const f = fixture({ configured: true, fstab: FSTAB, swapfile: true });
		const r = f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(join(f.root, "etc/fstab"), "utf8")).toBe(
			"UUID=abc / ext4 errors=remount-ro 0 1\n#neo-state: /swapfile none swap sw 0 0\nUUID=def none swap sw 0 0\n/dev/sda3 none swap sw 0 0\n",
		);
		// and again: no change
		const once = readFileSync(join(f.root, "etc/fstab"), "utf8");
		f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(readFileSync(join(f.root, "etc/fstab"), "utf8")).toBe(once);
	});

	test("without the volume's swapfile nothing is touched and the stage warns", () => {
		const f = fixture({ configured: true, fstab: FSTAB, swapfile: false });
		const r = f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(join(f.root, "etc/fstab"), "utf8")).toBe(FSTAB);
		expect(String(r.stderr)).toContain("swapfile does not exist");
	});
});

describe("shellcheck", () => {
	test("the new shell files are clean", () => {
		const r = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
		if (r.status !== 0) return; // shellcheck is not installed here: the check script runs it
		const files = [
			"state-lock/binds.sh",
			"stages/58-state-lock.sh",
			"stages/89-state-lock-units.sh",
			"stages/10-preflight.sh",
			"lib.sh",
			"verify.sh",
		].map((f) => join(INSTALL, f));
		const out = spawnSync("shellcheck", ["-x", "-P", INSTALL, ...files], {
			encoding: "utf8",
		});
		expect(out.stdout + out.stderr).toBe("");
		expect(out.status).toBe(0);
	});
});

describe("neo-unlock and the ssh keys on the readable root", () => {
	const rootKeys = (f: Fixture) => join(f.root, "etc/ssh/authorized_keys/user");
	const dropin = (f: Fixture) =>
		join(f.root, "etc/ssh/sshd_config.d/50-neo-state.conf");
	const STAGE = BOTH; // the default target is set at the end of stage 89 (review N2)

	test("neo-unlock is installed as /usr/local/sbin/neo-unlock, root's, executable", () => {
		const f = fixture({ configured: true });
		expect(f.run(STAGE).status).toBe(0);
		const p = join(f.root, "usr/local/sbin/neo-unlock");
		expect(readFileSync(p, "utf8")).toBe(read("bin/neo-unlock"));
		expect(statSync(join(INSTALL, "bin/neo-unlock")).mode & 0o111).not.toBe(0);
	});

	test("the keys of the login user are copied once, without neod's own terminal key, and sshd reads them first", () => {
		const f = fixture({
			configured: true,
			login: true,
			homeKeys: `${OWN_1}\n${NEO_KEY}\n\n${OWN_2}\n`,
		});
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(rootKeys(f), "utf8")).toBe(`${OWN_1}\n${OWN_2}\n`);
		expect(readFileSync(rootKeys(f), "utf8")).not.toContain("neo-terminal");
		expect(readFileSync(dropin(f), "utf8")).toBe(
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u .ssh/authorized_keys\n",
		);
		expect(r.calls).toContain("sshd -t");
		expect(r.calls).toContain("systemctl reload ssh.service");
		// sshd was checked before it was reloaded
		expect(r.calls.indexOf("sshd -t")).toBeLessThan(
			r.calls.indexOf("systemctl reload ssh.service"),
		);
	});

	test("an existing /etc/ssh/authorized_keys/<user> is the owner's and is not overwritten", () => {
		const f = fixture({
			configured: true,
			login: true,
			homeKeys: `${OWN_1}\n`,
			existingRootKeys: `${OWN_2}\n`,
		});
		expect(f.run(STAGE).status).toBe(0);
		expect(readFileSync(rootKeys(f), "utf8")).toBe(`${OWN_2}\n`);
	});

	test("a home with only neod's key, or no key file, copies nothing, warns, and the stage stops without making the host locked (review I10)", () => {
		for (const homeKeys of [`${NEO_KEY}\n`, undefined]) {
			const f = fixture({ configured: true, login: true, homeKeys });
			const r = f.run(STAGE);
			expect(r.status, String(r.stderr)).not.toBe(0);
			expect(existsSync(rootKeys(f))).toBe(false);
			expect(String(r.stderr)).toContain(
				"no key for ssh while the host is locked",
			);
			expect(String(r.stderr)).toContain("is missing or empty");
			expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
		}
	});

	test("no login user known: nothing is copied, no sshd setting is changed and the default target stays", () => {
		const f = fixture({
			configured: true,
			login: false,
			homeKeys: `${OWN_1}\n`,
		});
		const r = f.run(STAGE);
		expect(r.status).not.toBe(0);
		expect(existsSync(rootKeys(f))).toBe(false);
		expect(existsSync(dropin(f))).toBe(false);
		expect(String(r.stderr)).toContain("no login user is known");
		expect(r.calls).not.toContain("sshd -t");
		expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
	});

	test("an sshd -t that fails takes the drop-in back and does not reload sshd", () => {
		const f = fixture({
			configured: true,
			login: true,
			homeKeys: `${OWN_1}\n`,
			sshdFails: true,
		});
		const r = f.run(STAGE);
		// without the drop-in sshd does not read the root copy: the lockout check stops the stage before the default target
		expect(r.status, String(r.stderr)).not.toBe(0);
		expect(existsSync(dropin(f))).toBe(false);
		expect(r.calls).toContain("sshd -t");
		expect(r.calls).not.toContain("systemctl reload ssh.service");
		expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
		expect(String(r.stderr)).toContain("sshd -t failed");
		expect(String(r.stderr)).toContain("not from /etc/ssh/authorized_keys/%u");
	});

	test("an earlier good drop-in is restored when a changed one fails the check", () => {
		const f = fixture({
			configured: true,
			login: true,
			homeKeys: `${OWN_1}\n`,
			sshdFails: true,
		});
		mkdirSync(dirname(dropin(f)), { recursive: true });
		writeFileSync(
			dropin(f),
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u\n",
		);
		f.run(STAGE);
		expect(readFileSync(dropin(f), "utf8")).toBe(
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u\n",
		);
	});

	test("the second run changes nothing: no reload, no copy", () => {
		const f = fixture({
			configured: true,
			login: true,
			homeKeys: `${OWN_1}\n`,
		});
		f.run(STAGE);
		writeFileSync(join(f.root, "calls.log"), "");
		const keysBefore = readFileSync(rootKeys(f), "utf8");
		const second = f.run(STAGE);
		expect(second.status).toBe(0);
		expect(second.calls).toEqual([]);
		expect(readFileSync(rootKeys(f), "utf8")).toBe(keysBefore);
	});

	test("the drop-in file is a plain sshd_config fragment: one AuthorizedKeysFile line (a fixture a syntax check accepts)", () => {
		const fragment =
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u .ssh/authorized_keys\n";
		// only keywords with arguments, no Match block that would change what follows it
		expect(fragment.split("\n").filter(Boolean)).toHaveLength(1);
		expect(fragment).toMatch(/^AuthorizedKeysFile (\S+ )+\S+\n$/);
		expect(read("stages/58-state-lock.sh")).toContain(
			"AuthorizedKeysFile $NEO_SSH_AUTH_DIR/%u .ssh/authorized_keys",
		);
		expect(read("lib.sh")).toContain(
			"NEO_SSH_AUTH_DIR=/etc/ssh/authorized_keys",
		);
	});
});

describe("the default target waits for a host that can be reached after a reboot (review I10)", () => {
	const STAGE = BOTH; // the default target is set at the end of stage 89 (review N2)
	const SET_DEFAULT = "systemctl set-default neo-locked.target";

	test("everything in place: the default target is set, and nothing is said about a lockout", () => {
		const f = fixture({ configured: true });
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(r.calls).toContain(SET_DEFAULT);
		expect(String(r.stderr)).not.toContain("reachable");
	});

	const broken: [string, Parameters<typeof fixture>[0], string][] = [
		[
			"an earlier sshd drop-in or Match block wins: the effective AuthorizedKeysFile does not name the root copy",
			{ sshdEffective: "authorizedkeysfile .ssh/authorized_keys\n" },
			"not from /etc/ssh/authorized_keys/%u",
		],
		[
			"the key file of the root copy is empty",
			{ existingRootKeys: "" },
			"is missing or empty",
		],
		[
			"the key file holds only text that is no public key",
			{ existingRootKeys: "ssh-ed25519 AAAAmine me@laptop\n" },
			"holds no public key that ssh-keygen can read",
		],
		[
			"the lock page has no certificate",
			{ cert: "none" },
			"has no certificate yet",
		],
		[
			"the certificate expires within 7 days",
			{ cert: "expiring" },
			"expires within 7 days",
		],
		[
			"the key does not belong to the certificate",
			{ cert: "mismatch" },
			"does not belong to the certificate",
		],
	];
	// review m7: sshd -T is asked for the addresses the house and the tailnet reach the host on, and for the whole login
	const GOOD = `authorizedkeysfile /etc/ssh/authorized_keys/%u .ssh/authorized_keys\npubkeyauthentication yes\n`;
	const sshdBroken: [string, Parameters<typeof fixture>[0], string][] = [
		[
			"a Match Address block for the LAN overrides AuthorizedKeysFile",
			{
				lanIp: "192.168.1.20",
				sshdEffectiveFor: {
					"192.168.1.20":
						"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes\n",
				},
			},
			"192.168.1.20",
		],
		[
			"a Match Address block for the tailnet overrides AuthorizedKeysFile",
			{
				tailscaleIp: "100.64.0.7",
				sshdEffectiveFor: {
					"100.64.0.7":
						"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes\n",
				},
			},
			"100.64.0.7",
		],
		[
			"public key authentication is off",
			{
				sshdEffective:
					"authorizedkeysfile /etc/ssh/authorized_keys/%u\npubkeyauthentication no\n",
			},
			"pubkeyauthentication",
		],
		[
			"AllowUsers does not list the login user",
			{ sshdEffective: `${GOOD}allowusers alice bob\n` },
			"AllowUsers",
		],
		[
			"AllowGroups does not list a group of the login user",
			{
				sshdEffective: `${GOOD}allowgroups sshusers\n`,
				groupsNuc: "user docker",
			},
			"AllowGroups",
		],
		[
			"DenyUsers names the login user",
			{ sshdEffective: `${GOOD}denyusers user\n` },
			"DenyUsers",
		],
		[
			"DenyGroups names a group of the login user",
			{
				sshdEffective: `${GOOD}denygroups docker\n`,
				groupsNuc: "user docker",
			},
			"DenyGroups",
		],
		[
			"AuthenticationMethods wants a second factor next to the key",
			{
				sshdEffective: `${GOOD}authenticationmethods publickey,keyboard-interactive\n`,
			},
			"AuthenticationMethods",
		],
	];
	for (const [name, opts, message] of sshdBroken) {
		test(`${name}: the stage stops and names it (review m7)`, () => {
			const f = fixture({ configured: true, ...opts });
			const r = f.run(STAGE);
			expect(r.status, String(r.stderr)).not.toBe(0);
			expect(String(r.stderr)).toContain(message);
			expect(r.calls).not.toContain(SET_DEFAULT);
		});
	}

	test("the patterns of AllowUsers/AllowGroups are never expanded as file names in the current folder (review 3, p9)", () => {
		const f = fixture({
			configured: true,
			sshdEffective: `${GOOD}allowusers u*\nallowgroups s*\n`,
			groupsNuc: "user sshusers",
		});
		// a file in the current folder that the glob would match, and that matches neither the login nor its groups
		writeFileSync(join(f.root, "uptime"), "");
		writeFileSync(join(f.root, "staff"), "");
		const r = f.run(
			`cd "$NEO_TEST_ROOT"\nstate_lock_sshd_problems user 127.0.0.1`,
		);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
	});

	test("sshd is asked with the local address and port as well, so a Match LocalAddress / LocalPort block is seen (E3b item 89)", () => {
		const f = fixture({ configured: true, sshdEffective: GOOD });
		const log = `${f.root}.sshd-log`;
		const r = f.run(
			`cd "$NEO_TEST_ROOT"\nNEO_TEST_SSHD_LOG=${log} state_lock_sshd_problems user 192.168.1.20`,
		);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
		expect(readFileSync(log, "utf8")).toContain(
			"user=user,host=localhost,addr=192.168.1.20,laddr=192.168.1.20,lport=22",
		);
		rmSync(log, { force: true });
	});

	test("the port comes from sshd -T: a Match LocalPort block that breaks the keys of port 2222 is found, and named with the port (E3b review 14, m3)", () => {
		const f = fixture({ configured: true, sshdEffective: GOOD });
		writeFileSync(join(f.root, "sshd-ports"), "2222\n22\n2222\n");
		writeFileSync(
			join(f.root, "sshd-effective-lport-2222"),
			"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes\n",
		);
		const log = `${f.root}.sshd-log-port`;
		const r = f.run(
			`cd "$NEO_TEST_ROOT"\nNEO_TEST_SSHD_LOG=${log} state_lock_sshd_problems user 192.168.1.20`,
		);
		expect(r.status, `${r.stdout}${r.stderr}`).not.toBe(0);
		expect(`${r.stdout}${r.stderr}`).toMatch(/not from .*\(port 2222\)/);
		const seen = readFileSync(log, "utf8");
		expect(seen).toContain("lport=2222");
		expect(seen).toContain("lport=22\n");
		// 2222 once, in the order sshd listed them
		expect(seen.match(/lport=2222/g)).toHaveLength(1);
		rmSync(log, { force: true });
	});

	test("a port that only a ListenAddress host:port or [v6]:port names is judged too; a bare address names none (review 15, N7)", () => {
		const f = fixture({ configured: true, sshdEffective: GOOD });
		writeFileSync(
			join(f.root, "sshd-listen"),
			"0.0.0.0:2222\n[::]:2200\n0.0.0.0\n::1\n192.168.1.20:2222\n",
		);
		writeFileSync(
			join(f.root, "sshd-effective-lport-2200"),
			"authorizedkeysfile .ssh/authorized_keys\npubkeyauthentication yes\n",
		);
		const log = `${f.root}.sshd-log-listen`;
		const r = f.run(
			`cd "$NEO_TEST_ROOT"\nNEO_TEST_SSHD_LOG=${log} state_lock_sshd_problems user 192.168.1.20`,
		);
		// the Match LocalPort block of 2200 breaks the keys: only found when 2200 is judged
		expect(r.status, `${r.stdout}${r.stderr}`).not.toBe(0);
		expect(`${r.stdout}${r.stderr}`).toMatch(/not from .*\(port 2200\)/);
		const seen = readFileSync(log, "utf8");
		expect(seen).toContain("lport=2222\n");
		expect(seen).toContain("lport=2200\n");
		// 2222 once (two lines name it), no port from the bare addresses, and no 22: sshd named ports, none of them 22
		expect(seen.match(/lport=2222/g)).toHaveLength(1);
		expect(seen).not.toContain("lport=22\n");
		rmSync(log, { force: true });
	});

	test("without a port line sshd -T is judged for port 22, and an explicit port argument is used as given", () => {
		const f = fixture({ configured: true, sshdEffective: GOOD });
		const log = `${f.root}.sshd-log-port2`;
		const r = f.run(
			`cd "$NEO_TEST_ROOT"\nNEO_TEST_SSHD_LOG=${log} state_lock_sshd_problems user 192.168.1.20 && NEO_TEST_SSHD_LOG=${log} state_lock_sshd_problems user 192.168.1.20 2200`,
		);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
		const seen = readFileSync(log, "utf8");
		expect(seen).toContain("lport=22\n");
		expect(seen).toContain("lport=2200\n");
		rmSync(log, { force: true });
	});

	test("AllowUsers/AllowGroups that include the login user, and good settings for every address, pass (review m7)", () => {
		const f = fixture({
			configured: true,
			lanIp: "192.168.1.20",
			tailscaleIp: "100.64.0.7",
			sshdEffective: `${GOOD}allowusers user@192.168.* alice\nallowgroups sshusers\n`,
			groupsNuc: "user sshusers",
		});
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(r.calls).toContain(SET_DEFAULT);
	});

	for (const [name, opts, message] of broken) {
		test(`${name}: the stage stops, says what is wrong and leaves the default target alone`, () => {
			const f = fixture({ configured: true, ...opts });
			const r = f.run(STAGE);
			expect(r.status).not.toBe(0);
			expect(String(r.stderr)).toContain(message);
			expect(String(r.stderr)).toContain(
				"the default target was not changed to neo-locked.target",
			);
			expect(r.calls).not.toContain(SET_DEFAULT);
			// the rest of the stage ran: the lock units and the unlock socket are there
			expect(r.calls).toContain("systemctl start neo-unlock-open.socket");
		});
	}

	test("a host that already boots locked only gets a warning: stopping the installer would unlock nothing", () => {
		const f = fixture({ configured: true, cert: "expiring" });
		writeFileSync(join(f.root, "default-target"), "neo-locked.target\n");
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).toContain(
			"may not be reachable while it is locked",
		);
		expect(String(r.stderr)).toContain("expires within 7 days");
		expect(r.calls).not.toContain(SET_DEFAULT);
	});

	test("the same check is a function of lib.sh that verify.sh calls", () => {
		const f = fixture({ configured: true });
		const after = `${STAGE}\nstate_lock_lockout_problems`;
		expect(f.run(after).status).toBe(0);
		const bad = fixture({ configured: true, cert: "none", login: false });
		const r = bad.run("state_lock_lockout_problems");
		expect(r.status).not.toBe(0);
		expect(String(r.stdout)).toContain("no login user is known");
		expect(String(r.stdout)).toContain("has no certificate yet");
		expect(read("verify.sh")).toContain("state_lock_lockout_problems");
	});

	// Final review M2: neo-unlock-open runs /usr/sbin/cryptsetup after every boot and nothing installs it
	test("a root without cryptsetup is a lockout problem: the opener could never open the volume", () => {
		const f = fixture({ configured: true, cryptsetup: false });
		const r = f.run("state_lock_lockout_problems");
		expect(r.status).not.toBe(0);
		expect(String(r.stdout)).toContain("cryptsetup is not installed");
		expect(String(r.stdout)).toContain("/usr/sbin/cryptsetup");
		// stage 89 stops before the default target is switched
		const stage = fixture({ configured: true, cryptsetup: false });
		const s = stage.run(STAGE);
		expect(s.status).not.toBe(0);
		expect(s.calls).not.toContain(SET_DEFAULT);
	});

	test("a copy of the keys that differs from ~/.ssh/authorized_keys is warned about (the copy is made once)", () => {
		const f = fixture({ configured: true, existingRootKeys: `${OWN_1}\n` });
		const same = f.run(STAGE);
		expect(String(same.stderr)).not.toContain("differ");
		// a key added to the home file afterwards is not in the root copy
		writeFileSync(
			join(f.root, "home/user/.ssh/authorized_keys"),
			`${OWN_1}\n${OWN_2}\n${NEO_KEY}\n`,
		);
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).toContain("differ");
		expect(f.run("state_lock_ssh_keys_differ").status).toBe(0);
	});
});

describe("a bind list that grew (review I9)", () => {
	const STAGE = BOTH;

	test("every target bound: binds.sh up is not run by the stage", () => {
		const f = fixture({ configured: true });
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(join(f.stub, "calls"), "utf8")).not.toContain(
			"mount --bind",
		);
	});

	test("a new target is given its source and bound while the host is unlocked, before the default target changes", () => {
		const f = fixture({ configured: true, unbound: ["/var/lib/logrotate"] });
		mkdirSync(join(f.root, "var/lib/logrotate"), { recursive: true });
		writeFileSync(join(f.root, "var/lib/logrotate/status"), "logrotate state");
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stdout)).toContain("binding them");
		expect(
			readFileSync(
				join(f.root, "srv/neo-state/binds/var/lib/logrotate/status"),
				"utf8",
			),
		).toBe("logrotate state");
		const stubCalls = readFileSync(join(f.stub, "calls"), "utf8");
		expect(stubCalls).toContain(
			`mount --bind ${f.root}/srv/neo-state/binds/var/lib/logrotate ${f.root}/var/lib/logrotate`,
		);
		// only the new one is bound
		expect(stubCalls.match(/mount --bind/g)).toHaveLength(1);
		expect(r.calls).toContain("systemctl set-default neo-locked.target");
		// the root's copy below the bind is emptied once the volume holds the verified copy, and the root is trimmed (review N4)
		expect(existsSync(join(f.root, "var/lib/logrotate/status"))).toBe(false);
		expect(stubCalls).toContain(`fstrim ${f.root}/`);
		expect(String(r.stdout)).toContain(
			"emptied the root's copy of /var/lib/logrotate",
		);
	});

	test("a second run has nothing to empty: no trim, nothing touched (review N4)", () => {
		const f = fixture({ configured: true, unbound: ["/var/lib/logrotate"] });
		mkdirSync(join(f.root, "var/lib/logrotate"), { recursive: true });
		writeFileSync(join(f.root, "var/lib/logrotate/status"), "logrotate state");
		expect(f.run(STAGE).status).toBe(0);
		writeFileSync(join(f.stub, "calls"), "");
		expect(f.run(STAGE).status).toBe(0);
		expect(readFileSync(join(f.stub, "calls"), "utf8")).not.toContain("fstrim");
	});

	test("a source the volume lost (it is in the record) is not made up: the installer stops with the path and the default target stays", () => {
		const f = fixture({
			configured: true,
			unbound: ["/var/lib/docker"],
			lost: true,
		});
		const r = f.run(STAGE);
		expect(r.status).not.toBe(0);
		expect(String(r.stderr)).toContain("/var/lib/docker");
		expect(String(r.stderr)).toContain("binds.created");
		expect(existsSync(join(f.root, "srv/neo-state/binds/var/lib/docker"))).toBe(
			false,
		);
		expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
	});

	test("when binding fails the installer stops with the reason and the default target is not touched", () => {
		const f = fixture({ configured: true, unbound: ["/var/lib/logrotate"] });
		// a source of the wrong type is a real error for binds.sh
		mkdirSync(join(f.root, "srv/neo-state/binds/var/lib"), { recursive: true });
		writeFileSync(
			join(f.root, "srv/neo-state/binds/var/lib/logrotate"),
			"a file",
		);
		const r = f.run(STAGE);
		expect(r.status).not.toBe(0);
		expect(String(r.stderr)).toContain("could not be bound");
		expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
	});
});

describe("units that pull a listed unit in at a locked boot (review I6)", () => {
	test("stage 89 names a unit outside units.list that wants a listed one", () => {
		const f = fixture({
			configured: true,
			reverseDeps: {
				"libvirtd.service": [
					"neo-unlocked.target",
					"libvirtd.socket",
					"libvirt-guests-extra.service",
				],
			},
		});
		const r = f.run(BOTH);
		// the stray unit would start libvirtd from the empty root at a locked boot: the default target is not switched (review N2)
		expect(r.status).not.toBe(0);
		expect(String(r.stderr)).toContain(
			"libvirt-guests-extra.service wants libvirtd.service",
		);
		expect(String(r.stderr)).toContain(
			"the default target was not changed to neo-locked.target",
		);
		expect(String(r.stderr)).not.toContain("libvirtd.socket wants");
		expect(String(r.stderr)).not.toContain("neo-unlocked.target wants");
		expect(r.calls).not.toContain("systemctl set-default neo-locked.target");
	});

	test("a host that already boots locked only gets the warning", () => {
		const f = fixture({
			configured: true,
			reverseDeps: {
				"libvirtd.service": [
					"neo-unlocked.target",
					"libvirt-guests-extra.service",
				],
			},
		});
		writeFileSync(join(f.root, "default-target"), "neo-locked.target\n");
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).toContain(
			"libvirt-guests-extra.service wants libvirtd.service",
		);
	});

	// nfs-common as Debian 13 installs it (stage 68 on every host unless --no-nas): rpc-statd-notify.service is static, and the
	// enabled nfs-client.target (WantedBy multi-user.target remote-fs.target) wants it (review 3, P1). With only the NFS services
	// listed, nfs-client.target was a stray dependent and stage 89 refused the switch on every NFS-capable host.
	test("a host with nfs-common: stage 89 takes nfs-client.target out of multi-user.target and switches the default target (review 3, P1)", () => {
		const f = fixture({ configured: true });
		writeFileSync(
			join(f.root, "unit-wants"),
			[
				"nfs-client.target rpc-statd-notify.service",
				"nfs-client.target remote-fs-pre.target",
				"nfs-client.target auth-rpcgss-module.service",
				"rpc-statd.service rpc-statd-notify.service",
				"remote-fs.target remote-fs-pre.target",
				"",
			].join("\n"),
		);
		mkdirSync(join(f.root, "wanted-by"), { recursive: true });
		writeFileSync(
			join(f.root, "wanted-by/nfs-client.target"),
			"multi-user.target\nremote-fs.target\n",
		);
		writeFileSync(
			join(f.root, "wanted-by/nfs-blkmap.service"),
			"nfs-client.target\n",
		);
		// Debian enables both (dh_installsystemd), whatever units.list says about them
		writeFileSync(join(f.root, "enabled/nfs-client.target"), "");
		writeFileSync(join(f.root, "enabled/nfs-blkmap.service"), "");
		writeFileSync(
			join(f.root, "existing-units"),
			`${readFileSync(join(f.root, "existing-units"), "utf8")}nfs-client.target\nnfs-blkmap.service\n`,
		);
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).not.toContain("wants rpc-statd-notify.service");
		expect(String(r.stderr)).not.toContain("wants nfs-client.target");
		expect(r.calls).toContain("systemctl disable -- nfs-client.target");
		expect(
			existsSync(
				join(
					f.root,
					"etc/systemd/system/neo-unlocked.target.wants/nfs-client.target",
				),
			),
		).toBe(true);
		expect(
			existsSync(
				join(
					f.root,
					"etc/systemd/system/nfs-client.target.d/50-neo-state.conf",
				),
			),
		).toBe(true);
		expect(r.calls).toContain("systemctl set-default neo-locked.target");
		expect(f.run("state_lock_stray_dependents").status).toBe(0);
	});

	// E3b review 14, m1: an on-demand unit that only the (listed, held back) nfs-client.target wants is not taken out of anything: units.list says the
	// wiring leaves nfs-blkmap enabled there. The same unit with a link in multi-user.target.wants (an unlisted unit) is taken out.
	test("an on-demand unit enabled only below a listed unit's .wants is left enabled; with a multi-user.target link it is taken out (E3b review 14, m1)", () => {
		const f = fixture({ configured: true });
		const sys = join(f.root, "etc/systemd/system");
		mkdirSync(join(sys, "nfs-client.target.wants"), { recursive: true });
		writeFileSync(join(sys, "nfs-client.target.wants/nfs-blkmap.service"), "");
		writeFileSync(join(f.root, "enabled/nfs-blkmap.service"), "");
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(r.calls).not.toContain("systemctl disable -- nfs-blkmap.service");
		expect(
			existsSync(join(sys, "nfs-client.target.wants/nfs-blkmap.service")),
		).toBe(true);
		// a second host: the same link plus one in multi-user.target.wants
		const g = fixture({ configured: true });
		const gsys = join(g.root, "etc/systemd/system");
		mkdirSync(join(gsys, "nfs-client.target.wants"), { recursive: true });
		writeFileSync(join(gsys, "nfs-client.target.wants/nfs-blkmap.service"), "");
		mkdirSync(join(gsys, "multi-user.target.wants"), { recursive: true });
		writeFileSync(join(gsys, "multi-user.target.wants/nfs-blkmap.service"), "");
		writeFileSync(join(g.root, "enabled/nfs-blkmap.service"), "");
		const s = g.run(BOTH);
		expect(s.status, String(s.stderr)).toBe(0);
		expect(s.calls).toContain("systemctl disable -- nfs-blkmap.service");
	});

	// E3b review 14, m2: a vendor link (/usr/lib/systemd/system/multi-user.target.wants) counts like one below /etc/systemd/system
	test("an on-demand unit linked in multi-user.target.wants by the vendor folder is taken out too (E3b review 14, m2)", () => {
		const f = fixture({ configured: true });
		const vendor = join(f.root, "usr/lib/systemd/system");
		mkdirSync(join(vendor, "multi-user.target.wants"), { recursive: true });
		writeFileSync(
			join(vendor, "multi-user.target.wants/nfs-blkmap.service"),
			"",
		);
		writeFileSync(join(f.root, "enabled/nfs-blkmap.service"), "");
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(r.calls).toContain("systemctl disable -- nfs-blkmap.service");
	});

	test("with only listed dependents (and the target) it is quiet", () => {
		const f = fixture({
			configured: true,
			reverseDeps: {
				"docker.service": ["neo-unlocked.target", "docker.socket"],
			},
		});
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).not.toContain(
			"pull a unit that needs the volume in",
		);
		expect(f.run("state_lock_stray_dependents").status).toBe(0);
	});

	// Debian 13: nfs-utils.service is a dummy that rpc-statd(-notify) and nfs-blkmap are PartOf; list-dependencies --reverse shows it,
	// nothing starts it at a locked boot (E3b bug 8)
	test("a unit that only has the listed one as PartOf= is no stray dependent; one that also Wants= it is", () => {
		const f = fixture({
			configured: true,
			reverseDeps: {
				"rpc-statd-notify.service": [
					"neo-unlocked.target",
					"nfs-utils.service",
				],
			},
		});
		writeFileSync(
			join(f.root, "part-of"),
			"rpc-statd-notify.service nfs-utils.service\n",
		);
		expect(f.run("state_lock_stray_dependents").status).toBe(0);
		rmSync(join(f.root, "part-of"));
		const r = f.run("state_lock_stray_dependents");
		expect(r.status).toBe(1);
		expect(String(r.stdout)).toContain(
			"nfs-utils.service wants rpc-statd-notify.service",
		);
	});
});

describe("the locked-mode DNS (review I5)", () => {
	const STAGE = '. "$HERE/stages/58-state-lock.sh"';
	const LOCKED = ["neo-dns-locked-lan.service", "neo-dns-locked-ts.service"];

	test("stage 58 installs both units, enables them for neo-locked.target and starts neither (neod writes their files later)", () => {
		const f = fixture({ configured: true });
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		for (const u of LOCKED) {
			expect(readFileSync(join(f.root, "etc/systemd/system", u), "utf8")).toBe(
				read(`units/${u}`),
			);
			expect(r.calls).toContain(`systemctl enable --quiet ${u}`);
			expect(r.calls).not.toContain(`systemctl start ${u}`);
		}
	});

	// systemctl show neo.service lists the drop-in's ReadWritePaths after the unit's own: verify.sh must expect it on a host with the lock (E3b bug 11)
	// the function verify.sh asks for the value it expects, RUN against both hosts (E3b review 14, m5: the test used to grep verify.sh's text)
	test("the ReadWritePaths verify.sh expects for neo.service include the drop-in's folder when the state lock is configured, and only then", () => {
		expect(read("state-lock/neo-dropin.conf")).toContain(
			"ReadWritePaths=-/etc/neo/unlock-dns",
		);
		const locked = fixture({ configured: true });
		const plain = fixture({ configured: false });
		const run = (f: ReturnType<typeof fixture>, docker: string) =>
			String(f.run(`neo_expected_rw_paths ${docker}`).stdout).trim();
		expect(run(locked, "1")).toBe(
			"/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop -/run/neo-signin /srv/stacks -/etc/neo/unlock-dns",
		);
		expect(run(locked, "0")).toBe(
			"/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop -/run/neo-signin -/etc/neo/unlock-dns",
		);
		expect(run(plain, "1")).toBe(
			"/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop -/run/neo-signin /srv/stacks",
		);
		expect(run(plain, "0")).toBe(
			"/var/lib/neo -/var/lib/neo-gateway -/var/lib/neonotesnas -/var/lib/neomemorynas -/run/neo-drop -/run/neo-signin",
		);
		// and verify.sh uses that function for both of its checks
		expect(read("verify.sh")).toContain(
			'prop_is ReadWritePaths "$(neo_expected_rw_paths 1)"',
		);
		expect(read("verify.sh")).toContain(
			'prop_is ReadWritePaths "$(neo_expected_rw_paths 0)"',
		);
	});

	// E3b review 14, m7: nothing but sshd, tailscaled and the lock page may listen while locked: LLMNR (systemd-resolved, 5355) is switched off
	test("stage 58 switches LLMNR off where systemd-resolved and NetworkManager are, once, and writes nothing where they are not (E3b review 14, m7)", () => {
		const f = fixture({ configured: true });
		const resolved = join(
			f.root,
			"etc/systemd/resolved.conf.d/50-neo-no-llmnr.conf",
		);
		const nm = join(f.root, "etc/NetworkManager/conf.d/50-neo-no-llmnr.conf");
		const none = f.run(STAGE);
		expect(none.status, String(none.stderr)).toBe(0);
		expect(existsSync(resolved)).toBe(false);
		expect(existsSync(nm)).toBe(false);
		mkdirSync(join(f.root, "usr/lib/systemd/system"), { recursive: true });
		writeFileSync(
			join(f.root, "usr/lib/systemd/system/systemd-resolved.service"),
			"",
		);
		mkdirSync(join(f.root, "etc/NetworkManager"), { recursive: true });
		const r = f.run(STAGE);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(resolved, "utf8")).toBe(
			read("state-lock/resolved-no-llmnr.conf"),
		);
		expect(readFileSync(resolved, "utf8")).toContain("LLMNR=no");
		expect(readFileSync(nm, "utf8")).toBe(read("state-lock/nm-no-llmnr.conf"));
		expect(readFileSync(nm, "utf8")).toContain("connection.llmnr=no");
		expect(r.calls).toContain("systemctl try-restart systemd-resolved.service");
		// the second run changes nothing
		writeFileSync(join(f.root, "calls.log"), "");
		const again = f.run(STAGE);
		expect(again.calls).not.toContain(
			"systemctl try-restart systemd-resolved.service",
		);
	});

	test("neod may write /etc/neo/unlock-dns (drop-in of neo.service) and the folder is made for neod and the dnsmasq group", () => {
		const f = fixture({ configured: true });
		const r = f.run(STAGE);
		expect(
			readFileSync(
				join(f.root, "etc/systemd/system/neo.service.d/61-neo-unlock-dns.conf"),
				"utf8",
			),
		).toBe(read("state-lock/neo-dropin.conf"));
		expect(read("state-lock/neo-dropin.conf")).toContain(
			"ReadWritePaths=-/etc/neo/unlock-dns",
		);
		expect(existsSync(join(f.root, "etc/neo/unlock-dns"))).toBe(true);
		// neo.service must restart to get the new sandbox, and the second run changes nothing
		expect(String(r.stdout) + String(r.stderr)).not.toContain("error");
		writeFileSync(join(f.root, "calls.log"), "");
		const second = f.run(STAGE);
		expect(second.status, String(second.stderr)).toBe(0);
		expect(second.calls.filter((c) => c.includes("daemon-reload"))).toEqual([]);
	});

	test("without the state lock nothing of it exists: no unit, no drop-in, no folder", () => {
		const f = fixture({ configured: false });
		const before = listing(f.root);
		expect(f.run(BOTH).status).toBe(0);
		expect(listing(f.root).filter((p) => p !== "/calls.log")).toEqual(
			before.filter((p) => p !== "/calls.log"),
		);
		expect(existsSync(join(f.root, "etc/neo/unlock-dns"))).toBe(false);
		expect(
			existsSync(join(f.root, "etc/systemd/system/neo-dns-locked-lan.service")),
		).toBe(false);
	});

	test("they are readable-root units (they run while locked), not units.list ones", () => {
		for (const u of LOCKED) {
			expect(read("state-lock/readable-root.list")).toContain(u);
			expect(read("state-lock/units.list")).not.toContain(u);
			expect(read("lib.sh")).toContain(u);
		}
	});
});

describe("the default target is switched last (review N2)", () => {
	const S58 = '. "$HERE/stages/58-state-lock.sh"';
	const SET_DEFAULT = "systemctl set-default neo-locked.target";
	const dropinOf = (f: { root: string }, unit: string) =>
		join(f.root, "etc/systemd/system", `${unit}.d/50-neo-state.conf`);

	test("a run that stops after stage 58 (a later stage dies) leaves the default target and the units as they were", () => {
		const f = fixture({ configured: true });
		const r = f.run(S58);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(r.calls).not.toContain(SET_DEFAULT);
		expect(existsSync(join(f.root, "default-target"))).toBe(false);
		// the units are not wired yet either: both belong together
		expect(existsSync(dropinOf(f, "docker.service"))).toBe(false);
	});

	test("stages 58 and 89 together wire the units first and set the default target after them", () => {
		const f = fixture({ configured: true });
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(existsSync(dropinOf(f, "docker.service"))).toBe(true);
		expect(r.calls.indexOf(SET_DEFAULT)).toBeGreaterThan(
			r.calls.indexOf("systemctl disable -- docker.service"),
		);
		expect(readFileSync(join(f.root, "default-target"), "utf8")).toContain(
			"neo-locked.target",
		);
	});

	test("a host that already boots locked is wired by stage 58 itself: a partial upgrade never leaves a new unit without its drop-in", () => {
		const f = fixture({ configured: true });
		writeFileSync(join(f.root, "default-target"), "neo-locked.target\n");
		const r = f.run(S58);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(readFileSync(dropinOf(f, "docker.service"), "utf8")).toBe(
			read("state-lock/dropin.conf"),
		);
		expect(readFileSync(dropinOf(f, "apt-daily.timer"), "utf8")).toBe(
			read("state-lock/dropin.conf"),
		);
	});
});

describe("the recovery key folder on the volume is root's alone (review 5, concern 1, m11)", () => {
	const CHECK = "state_lock_recovery_modes";
	// the tests do not run as root: the owner they expect is whoever runs them
	const mine = () => `${process.env.USER ?? "root"}:`;
	const make = (mode: number, files: Record<string, number> = {}) => {
		const f = fixture({ configured: true });
		const dir = join(f.root, "srv/neo-state/recovery");
		mkdirSync(dir, { recursive: true });
		chmodSync(dir, mode);
		for (const [name, m] of Object.entries(files)) {
			writeFileSync(join(dir, name), "secret\n");
			chmodSync(join(dir, name), m);
		}
		return { f, dir };
	};
	const run = (f: ReturnType<typeof fixture>) =>
		f.run(
			`NEO_STATE_LOCK_OWNER="$(file_mode_owner "$NEO_STATE_LOCK_ROOT/srv/neo-state/recovery" | cut -d' ' -f2)" ${CHECK}`,
		);

	test("no recovery folder (a host that was not converted) passes", () => {
		const f = fixture({ configured: true });
		const r = f.run(CHECK);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
	});

	test("0700 folder with 0600 files passes", () => {
		const { f } = make(0o700, {
			"recovery-key": 0o600,
			"neo-recovery-code": 0o600,
		});
		const r = run(f);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
		expect(mine()).toContain(":");
	});

	test("a folder that others can enter, a file they can read, and a link are findings that name the path", () => {
		const { f, dir } = make(0o755, {
			"recovery-key": 0o644,
			"neo-recovery-code": 0o600,
		});
		symlinkSync("/etc/passwd", join(dir, "link"));
		const r = run(f);
		expect(r.status).not.toBe(0);
		const out = String(r.stdout);
		expect(out).toContain(
			"/srv/neo-state/recovery is not a folder of mode 0700",
		);
		expect(out).toContain(
			"recovery/recovery-key is not a plain file of mode 0600",
		);
		expect(out).toContain("recovery/link is not a plain file");
		expect(out).not.toContain("neo-recovery-code");
	});

	test("verify.sh runs it", () => {
		expect(read("verify.sh")).toContain(
			'check_output "the recovery key folder is 0700 root and its files 0600 root" state_lock_recovery_modes',
		);
	});
});

describe("nothing of a bound path stays on the root below its bind (review N4)", () => {
	const CHECK = "state_lock_root_below_binds";
	const clean = () => {
		const f = fixture({ configured: true });
		// the fixture's neo.env lives on the fake root: below the bind of /etc/neo/neo.env it must be empty
		writeFileSync(join(f.root, "etc/neo/neo.env"), "");
		// and so is the login user's home (the fixture's keys)
		rmSync(join(f.root, "home"), { recursive: true, force: true });
		return f;
	};

	test("a root whose bind targets are empty passes", () => {
		const f = clean();
		const r = f.run(CHECK);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
	});

	test("a file or folder left below a bind fails and names the path, the journal included", () => {
		const f = clean();
		mkdirSync(join(f.root, "var/lib/logrotate"), { recursive: true });
		writeFileSync(join(f.root, "var/lib/logrotate/status"), "x");
		mkdirSync(join(f.root, "var/log/journal/abc"), { recursive: true });
		writeFileSync(join(f.root, "etc/neo/neo.env"), "NEO_SECRET=1\n");
		const r = f.run(CHECK);
		expect(r.status).not.toBe(0);
		const out = String(r.stdout);
		expect(out).toContain("/var/lib/logrotate/status");
		expect(out).toContain("/var/log/journal");
		expect(out).toContain("/etc/neo/neo.env");
	});

	test("what a login while locked and a sandboxed unit leave (wtmp, btmp, lastlog, systemd-private-*) is not a finding", () => {
		const f = clean();
		for (const p of [
			"var/log/wtmp",
			"var/log/btmp",
			"var/log/lastlog",
			"var/log/faillog",
			"var/tmp/systemd-private-abc-neo-unlock-web.service-x/tmp/f",
		]) {
			mkdirSync(join(f.root, p, ".."), { recursive: true });
			writeFileSync(join(f.root, p), "x");
		}
		const r = f.run(CHECK);
		expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
	});

	// review 3, p5: systemd-tmpfiles runs at every locked boot and makes these on the root; verify must not FAIL on every host for them.
	test("empty folders that systemd-tmpfiles makes below a bind (/var/log/private, /root/.ssh) are not findings; a file in one, or another empty folder, is (review 3, p5)", () => {
		const f = clean();
		writeFileSync(
			join(f.stub, "tmpfiles.conf"),
			[
				"# systemd.conf, provision.conf",
				"d /var/log/private 0700 root root -",
				"d- /root/.ssh/ 0700 root root -",
				"q /var/tmp 1777 root root 30d",
				"d /var/log/journal/%m 2755 root systemd-journal - -",
				"f /var/log/wtmp 0664 root utmp -",
				// Debian 13: tmpfiles makes this link on the root at every boot, the type is written L$ (E3b bug 9)
				"L$ /var/log/README - - - - ../../usr/share/doc/systemd/README.logs",
				"",
			].join("\n"),
		);
		mkdirSync(join(f.root, "var/log/private"), { recursive: true });
		symlinkSync(
			"../../usr/share/doc/systemd/README.logs",
			join(f.root, "var/log/README"),
		);
		mkdirSync(join(f.root, "root/.ssh"), { recursive: true });
		const ok = f.run(CHECK);
		expect(ok.status, `${ok.stdout}${ok.stderr}`).toBe(0);
		// a stack's empty volume folder is a name, and a key file is content: both stay findings
		mkdirSync(join(f.root, "var/lib/docker/volumes/media_data"), {
			recursive: true,
		});
		writeFileSync(join(f.root, "root/.ssh/authorized_keys"), "x");
		const r = f.run(CHECK);
		expect(r.status).not.toBe(0);
		expect(String(r.stdout)).toContain("/var/lib/docker/volumes/media_data");
		expect(String(r.stdout)).toContain("/root/.ssh/authorized_keys");
		expect(String(r.stdout)).not.toContain("/var/log/private");
		expect(String(r.stdout)).not.toContain("/var/log/README");
	});

	test("verify.sh runs it", () => {
		expect(read("verify.sh")).toContain(
			'check_output "no state path holds anything on the root below its bind" state_lock_root_below_binds',
		);
	});
});

describe("rpc_pipefs below a bind (review 4, m1)", () => {
	const pipefs = (f: { stub: string }, value: string) =>
		writeFileSync(join(f.stub, "nfsconf-pipefs"), value);

	test("Debian's /etc/nfs.conf (/run/rpc_pipefs) is quiet", () => {
		const f = fixture({ configured: true });
		expect(f.run("state_lock_pipefs_below_binds").status).toBe(0);
		const r = f.run(BOTH);
		expect(String(r.stderr)).not.toContain("rpc_pipefs");
	});

	test("a nfs.conf without the line puts it below /var/lib/nfs: the function says so and stage 89 warns", () => {
		const f = fixture({ configured: true });
		pipefs(f, "unset");
		const check = f.run("state_lock_pipefs_below_binds");
		expect(check.status).toBe(1);
		expect(String(check.stdout)).toContain("/var/lib/nfs/rpc_pipefs");
		expect(String(check.stdout)).toContain("pipefs-directory=/run/rpc_pipefs");
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(String(r.stderr)).toContain("state lock: NFS keeps rpc_pipefs in");
	});

	test("a directory that only shares a prefix with a bind target is fine", () => {
		const f = fixture({ configured: true });
		pipefs(f, "/var/lib/nfsrpc");
		expect(f.run("state_lock_pipefs_below_binds").status).toBe(0);
	});
});

describe("the apt hook that puts upgraded units behind the unlock again", () => {
	const LIB = "usr/local/lib/neo/state-lock";
	const HOOK = "etc/apt/apt.conf.d/53neo-state-lock";

	test("stage 58 installs the script, its two lists and the DPkg::Post-Invoke hook, never failing the upgrade", () => {
		const f = fixture({ configured: true });
		const r = f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(r.status, String(r.stderr)).toBe(0);
		for (const file of ["rewire.sh", "units.list", "dropin.conf"])
			expect(existsSync(join(f.root, LIB, file)), file).toBe(true);
		const hook = readFileSync(join(f.root, HOOK), "utf8");
		expect(hook).toContain("DPkg::Post-Invoke");
		expect(hook).toContain("/usr/local/lib/neo/state-lock/rewire.sh");
		expect(hook).toContain("|| true");
	});

	test("apt's view of the hook: a re-wire that fails exits 0 and leaves its words in the journal (review 5, m10)", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-apt-hook-"));
		try {
			const conf = readFileSync(
				join(INSTALL, "state-lock/apt-hook.conf"),
				"utf8",
			);
			const line = /DPkg::Post-Invoke \{ "(.*)"; \};/.exec(conf)?.[1] ?? "";
			expect(line).toContain("systemd-cat -t neo-state-lock");
			// the real script path becomes a stand-in that fails, and systemd-cat one that records what it is given
			const script = join(dir, "rewire.sh");
			writeFileSync(
				script,
				"#!/bin/sh\necho 'rewire: docker.service not found'\nexit 1\n",
				{
					mode: 0o755,
				},
			);
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "systemd-cat"),
				`#!/bin/sh\necho "args: $*" >> "${dir}/journal"\ncat >> "${dir}/journal"\n`,
				{ mode: 0o755 },
			);
			const run = (command: string, path: string) =>
				spawnSync("sh", ["-c", command], {
					encoding: "utf8",
					env: { PATH: path },
				});
			const command = line.replaceAll(
				"/usr/local/lib/neo/state-lock/rewire.sh",
				script,
			);
			const r = run(command, `${bin}:/usr/bin:/bin`);
			expect(r.status, String(r.stderr)).toBe(0);
			const journal = readFileSync(join(dir, "journal"), "utf8");
			expect(journal).toContain("args: -t neo-state-lock");
			expect(journal).toContain("rewire: docker.service not found");
			// without systemd-cat at all (a minimal chroot) the hook still does not fail apt
			rmSync(join(bin, "systemd-cat"));
			expect(run(command, `${bin}:/usr/bin:/bin`).status).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unconfigured host gets neither the hook nor the script (the stage is dormant)", () => {
		const f = fixture({ configured: false });
		f.run('. "$HERE/stages/58-state-lock.sh"');
		expect(existsSync(join(f.root, HOOK))).toBe(false);
		expect(existsSync(join(f.root, LIB))).toBe(false);
	});

	test("the installed copy re-wires what an upgrade enabled again, from its own lists", () => {
		const f = fixture({ configured: true });
		expect(f.run(BOTH).status).toBe(0);
		for (const u of ["neo.service", "docker.service"]) reenable(f.root, u);
		writeFileSync(join(f.root, "calls.log"), "");
		const r = f.run(
			`. "$NEO_TEST_ROOT/${LIB}/rewire.sh"\nneo_rewire_units "$NEO_TEST_ROOT/${LIB}"`,
		);
		expect(r.status, String(r.stderr)).toBe(0);
		expect([...r.calls].sort()).toEqual([
			"systemctl add-wants neo-unlocked.target docker.service",
			"systemctl add-wants neo-unlocked.target neo.service",
			"systemctl disable -- docker.service",
			"systemctl disable -- neo.service",
		]);
		// and a second run has nothing to do
		writeFileSync(join(f.root, "calls.log"), "");
		const again = f.run(
			`. "$NEO_TEST_ROOT/${LIB}/rewire.sh"\nneo_rewire_units "$NEO_TEST_ROOT/${LIB}"`,
		);
		expect(again.calls).toEqual([]);
	});

	// Final review M1: neo-drop-public.socket is WantedBy=sockets.target neo.service. `systemctl disable` takes both links away, and the
	// link in neo.service.wants is what makes a plain `systemctl start neo` start the socket again after PartOf=neo.service stopped it.
	// neo.service is behind the unlock itself, so the link starts nothing while the host is locked.
	test("the Drop socket keeps its link in neo.service.wants after the rewire (a plain stop and start of neod brings it back)", () => {
		const f = fixture({ configured: true });
		const link = join(
			f.root,
			"etc/systemd/system/neo.service.wants/neo-drop-public.socket",
		);
		const unlocked = join(
			f.root,
			"etc/systemd/system/neo-unlocked.target.wants/neo-drop-public.socket",
		);
		const r = f.run(BOTH);
		expect(r.status, String(r.stderr)).toBe(0);
		expect(existsSync(unlocked)).toBe(true);
		expect(existsSync(link)).toBe(true);
		expect(r.calls).toContain(
			"systemctl add-wants neo.service neo-drop-public.socket",
		);
		// an upgrade (postinst) enables the socket again, with its sockets.target link; the rewire takes both away and puts ours back
		writeFileSync(join(f.root, "enabled/neo-drop-public.socket"), "");
		mkdirSync(join(f.root, "etc/systemd/system/sockets.target.wants"), {
			recursive: true,
		});
		writeFileSync(
			join(
				f.root,
				"etc/systemd/system/sockets.target.wants/neo-drop-public.socket",
			),
			"",
		);
		rmSync(link);
		writeFileSync(join(f.root, "calls.log"), "");
		const again = f.run(
			'. "$NEO_TEST_ROOT/usr/local/lib/neo/state-lock/rewire.sh"\nneo_rewire_units "$NEO_TEST_ROOT/usr/local/lib/neo/state-lock"',
		);
		expect(again.status, String(again.stderr)).toBe(0);
		expect(again.calls).toContain(
			"systemctl disable -- neo-drop-public.socket",
		);
		expect(again.calls).toContain(
			"systemctl add-wants neo.service neo-drop-public.socket",
		);
		expect(existsSync(link)).toBe(true);
		// and a run with nothing to do does nothing
		writeFileSync(join(f.root, "calls.log"), "");
		const idle = f.run(
			'. "$NEO_TEST_ROOT/usr/local/lib/neo/state-lock/rewire.sh"\nneo_rewire_units "$NEO_TEST_ROOT/usr/local/lib/neo/state-lock"',
		);
		expect(idle.calls).toEqual([]);
	});

	test("run as a program without the config it does nothing, and says nothing", () => {
		const f = fixture({ configured: false });
		const r = spawnSync(TEST_BASH, [join(INSTALL, "state-lock/rewire.sh")], {
			encoding: "utf8",
			env: {
				PATH: `${STUBS}:${process.env.PATH ?? ""}`,
				STUB_STATE: f.stub,
				NEO_STATE_LOCK_ROOT: f.root,
			},
		});
		expect(r.status).toBe(0);
		expect(r.stdout + r.stderr).toBe("");
		expect(existsSync(join(f.stub, "calls"))).toBe(true);
		expect(readFileSync(join(f.stub, "calls"), "utf8")).toBe("");
	});
});

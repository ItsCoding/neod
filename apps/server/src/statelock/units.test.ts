import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// The unlock units are the security surface of the lock: what runs as root, who can reach its socket, and where the lock
// page may listen. These tests read the unit files as they are installed.

const INSTALL = fileURLToPath(new URL("../../../../install/", import.meta.url));
const unit = (name: string) => readFile(join(INSTALL, "units", name), "utf8");

/** The values of a key in a unit file (comments do not count). */
function directives(text: string, key: string): string[] {
	return text
		.split("\n")
		.filter((l) => l.startsWith(`${key}=`))
		.map((l) => l.slice(key.length + 1));
}

/** Like directives, but every space separated word of every line. */
function words(text: string, key: string): string[] {
	return directives(text, key).flatMap((v) => v.split(/\s+/).filter(Boolean));
}

describe("neo-unlock-open.socket", () => {
	test("root:neo-unlock 0660 in a 0750 directory, one process, no accept", async () => {
		const t = await unit("neo-unlock-open.socket");
		expect(directives(t, "ListenStream")).toEqual([
			"/run/neo-unlock/open.sock",
		]);
		expect(directives(t, "SocketUser")).toEqual(["root"]);
		expect(directives(t, "SocketGroup")).toEqual(["neo-unlock"]);
		expect(directives(t, "SocketMode")).toEqual(["0660"]);
		expect(directives(t, "DirectoryMode")).toEqual(["0750"]);
		expect(directives(t, "Accept")).toEqual(["no"]);
		expect(directives(t, "ExecStartPost")).toEqual([
			"/usr/bin/chgrp neo-unlock /run/neo-unlock",
		]);
		expect(directives(t, "ConditionPathExists")).toEqual([
			"/etc/neo/state-lock.conf",
		]);
	});
});

describe("neo-unlock-open.service", () => {
	test("root, sandboxed, no network, one capability, one fixed command, writes only /run/neo-unlock", async () => {
		const t = await unit("neo-unlock-open.service");
		expect(directives(t, "User")).toEqual(["root"]);
		expect(directives(t, "Group")).toEqual(["neo-unlock"]);
		expect(directives(t, "ExecStart")[0]).toMatch(
			/\/statelock\/open-main\.js$/,
		);
		for (const k of ["ExecStartPre", "ExecStartPost", "ExecStop", "ExecReload"])
			expect(directives(t, k), k).toEqual([]);
		expect(directives(t, "CapabilityBoundingSet")).toEqual(["CAP_SYS_ADMIN"]);
		expect(directives(t, "AmbientCapabilities")).toEqual([""]);
		expect(directives(t, "NoNewPrivileges")).toEqual(["yes"]);
		expect(directives(t, "ProtectSystem")).toEqual(["strict"]);
		expect(directives(t, "ReadWritePaths")).toEqual(["/run/neo-unlock"]);
		expect(directives(t, "PrivateNetwork")).toEqual(["yes"]);
		expect(directives(t, "RestrictAddressFamilies")[0]).not.toMatch(
			/AF_INET\b/,
		);
		expect(directives(t, "Restart")).toEqual(["no"]);
		// node plus cryptsetup's argon2 threads need more than 32 tasks (M3); cryptsetup's lock directory is root only (M7)
		expect(Number(directives(t, "TasksMax")[0])).toBeGreaterThanOrEqual(128);
		expect(directives(t, "RuntimeDirectoryMode")).toEqual(["0700"]);
		expect(directives(t, "UMask")).toEqual(["0027"]);
		// the secret has no way in through the unit
		expect(t).not.toMatch(/Environment(File)?=/);
		expect(t).not.toMatch(/LoadCredential|SetCredential/);
	});

	test("it needs the config and the socket, and does not run when the host is not locked-configured", async () => {
		const t = await unit("neo-unlock-open.service");
		expect(directives(t, "ConditionPathExists")).toEqual([
			"/etc/neo/state-lock.conf",
		]);
		expect(directives(t, "Requires")).toEqual(["neo-unlock-open.socket"]);
	});
});

describe("neo-unlock-web.service", () => {
	test("unprivileged, dynamic user in the neo-unlock group, binds low ports only, wanted by the locked target", async () => {
		const t = await unit("neo-unlock-web.service");
		expect(directives(t, "DynamicUser")).toEqual(["yes"]);
		expect(directives(t, "User")).toEqual([]);
		expect(directives(t, "SupplementaryGroups")).toEqual(["neo-unlock"]);
		// the TLS files come through systemd (root reads them), /etc/neo stays closed to the dynamic user
		expect(directives(t, "LoadCredential")).toEqual([
			"cert.pem:/etc/neo/unlock-tls/cert.pem",
			"key.pem:/etc/neo/unlock-tls/key.pem",
		]);
		expect(directives(t, "AmbientCapabilities")).toEqual([
			"CAP_NET_BIND_SERVICE",
		]);
		expect(directives(t, "CapabilityBoundingSet")).toEqual([
			"CAP_NET_BIND_SERVICE",
		]);
		expect(directives(t, "ProtectSystem")).toEqual(["strict"]);
		expect(directives(t, "ProtectHome")).toEqual(["yes"]);
		expect(directives(t, "PrivateTmp")).toEqual(["yes"]);
		// netlink is needed by os.networkInterfaces(): the lock page finds its LAN address with it (E3b bug 7)
		expect(directives(t, "RestrictAddressFamilies")).toEqual([
			"AF_INET AF_INET6 AF_UNIX AF_NETLINK",
		]);
		// a crash of the page is restarted (a locked host with a dead page has only ssh); its normal exit is status 0 and stays down (M1)
		expect(directives(t, "Restart")).toEqual(["on-failure"]);
		expect(directives(t, "RestartSec")).toEqual(["5"]);
		expect(directives(t, "WantedBy")).toEqual(["neo-locked.target"]);
		expect(directives(t, "ConditionPathExists")).toEqual([
			"/etc/neo/state-lock.conf",
		]);
		// "the binds are not up", not "the volume is closed": in the start-failed state the volume is open and the page must be
		// able to come back after a crash, which is where the owner needs it (review m6)
		expect(directives(t, "ConditionPathIsMountPoint")).toEqual([
			"!/var/lib/neo",
		]);
		// it must see /dev/mapper to tell locked from open
		expect(directives(t, "PrivateDevices")).toEqual(["no"]);
		expect(directives(t, "ReadWritePaths")).toEqual([]);
	});

	test("it never names a wildcard address or the tunnel", async () => {
		const t = await unit("neo-unlock-web.service");
		expect(t).not.toMatch(/0\.0\.0\.0|\[::\]/);
		expect(directives(t, "ExecStart").join(" ")).not.toMatch(/--(host|bind)/);
	});
});

describe("the targets and the mount and binds services", () => {
	test("neo-locked.target is not isolatable and wants nothing itself", async () => {
		const t = await unit("neo-locked.target");
		expect(directives(t, "Requires")).toEqual(["multi-user.target"]);
		expect(directives(t, "After")).toEqual(["multi-user.target"]);
		expect(directives(t, "AllowIsolate")).toEqual(["no"]);
		expect(directives(t, "Wants")).toEqual([]);
		expect(t).not.toMatch(/^\[Install\]/m);
	});

	test("neo-unlocked.target needs the binds service and has no fixed Wants list (stage 58 and 89 add them from units.list)", async () => {
		const t = await unit("neo-unlocked.target");
		expect(directives(t, "Requires")).toEqual(["neo-state-binds.service"]);
		expect(directives(t, "After")).toEqual(["neo-state-binds.service"]);
		expect(directives(t, "Wants")).toEqual([]);
		expect(directives(t, "AllowIsolate")).toEqual(["no"]);
	});

	test("the mount service is tied to the mapper device and only runs with the config", async () => {
		const t = await unit("neo-state-mount.service");
		expect(directives(t, "BindsTo")).toEqual([
			"dev-mapper-neo\\x2dstate.device",
		]);
		expect(words(t, "After")).toContain("dev-mapper-neo\\x2dstate.device");
		expect(directives(t, "Type")).toEqual(["oneshot"]);
		expect(directives(t, "RemainAfterExit")).toEqual(["yes"]);
		expect(directives(t, "ExecStart")).toEqual([
			"/usr/local/lib/neo/state-lock/binds.sh mount",
		]);
		// an assert fails the unit and so what Requires it; a condition would skip it and let the dependents start (I1)
		expect(directives(t, "AssertPathExists")).toEqual([
			"/etc/neo/state-lock.conf",
		]);
		expect(directives(t, "ConditionPathExists")).toEqual([]);
		// e2fsck of a big volume runs for minutes to hours (I2)
		expect(directives(t, "TimeoutStartSec")).toEqual(["infinity"]);
		// the unit never opens or closes the volume: no key material anywhere near it
		expect(t).not.toMatch(/cryptsetup|key-file|passphrase/i);
	});

	test("the binds service follows the mount service and runs binds.sh up", async () => {
		const t = await unit("neo-state-binds.service");
		expect(words(t, "Requires")).toContain("neo-state-mount.service");
		expect(words(t, "After")).toContain("neo-state-mount.service");
		expect(directives(t, "ExecStart")).toEqual([
			"/usr/local/lib/neo/state-lock/binds.sh up",
		]);
		expect(directives(t, "ExecStop")).toEqual([
			"/usr/local/lib/neo/state-lock/binds.sh down",
		]);
		expect(directives(t, "AssertPathExists")).toEqual([
			"/etc/neo/state-lock.conf",
		]);
		expect(directives(t, "ConditionPathExists")).toEqual([]);
	});

	test("both state units have no default dependencies and are ordered by hand (C1)", async () => {
		for (const name of ["neo-state-mount.service", "neo-state-binds.service"]) {
			const t = await unit(name);
			expect(directives(t, "DefaultDependencies"), name).toEqual(["no"]);
			expect(words(t, "Requires"), name).toContain("sysinit.target");
			expect(words(t, "After"), name).toEqual(
				expect.arrayContaining(["sysinit.target", "local-fs.target"]),
			);
			expect(words(t, "After"), name).not.toContain("basic.target");
			expect(directives(t, "Conflicts"), name).toEqual(["shutdown.target"]);
			expect(words(t, "Before"), name).toEqual(
				expect.arrayContaining(["shutdown.target", "umount.target"]),
			);
		}
	});

	test("no unit file in the repo names a stack, VM or share (the name rule), apart from the fixed neod names", async () => {
		for (const name of [
			"neo-locked.target",
			"neo-unlocked.target",
			"neo-state-mount.service",
			"neo-state-binds.service",
			"neo-unlock-open.socket",
			"neo-unlock-open.service",
			"neo-unlock-web.service",
		]) {
			expect(await unit(name), name).not.toMatch(/\/mnt\/neo\/|mnt-neo-[a-z]/);
		}
	});
});

describe("neo-dns-locked-lan/ts (the lock page's name while locked; review I5)", () => {
	const PAIRS = [
		["neo-dns-locked-lan.service", "neo-dns-lan.service", "lan.conf"],
		["neo-dns-locked-ts.service", "neo-dns-ts.service", "ts.conf"],
	] as const;

	test("only on a host with the lock, only while the binds are not up, only with neod's file; wanted by the locked target", async () => {
		for (const [name, , file] of PAIRS) {
			const t = await unit(name);
			expect(directives(t, "ConditionPathExists"), name).toEqual([
				"/etc/neo/state-lock.conf",
				`/etc/neo/unlock-dns/${file}`,
			]);
			// not "the volume is closed" (the mapper device): after a failed unlock the volume is open, the real DNS has not started, and a
			// crash of this unit must be restarted (review m6). Once the binds are up the real unit has taken over (N1).
			expect(directives(t, "ConditionPathIsMountPoint"), name).toEqual([
				"!/var/lib/neo-gateway",
			]);
			expect(directives(t, "WantedBy"), name).toEqual(["neo-locked.target"]);
		}
	});

	test("the real unit waits for the locked one (Before=), and nothing conflicts: the handover is a drop-in of the real unit (review N1)", async () => {
		for (const [name, real] of PAIRS) {
			const t = await unit(name);
			// Conflicts= would stop the locked resolver when the unlock starts, not when the real one can take over port 53
			expect(directives(t, "Conflicts"), name).toEqual([]);
			expect(directives(t, "Before"), name).toEqual([real]);
			// the real unit's own file is exactly as before: no mention of the locked one
			expect(await unit(real), real).not.toContain("locked");
		}
	});

	test("the handover drop-ins stop the locked unit only once the real unit's job runs, and tolerate it not running", async () => {
		for (const [name, real] of PAIRS) {
			const mode = name.includes("-lan.") ? "lan" : "ts";
			const text = await readFile(
				join(INSTALL, `state-lock/dns-handover-${mode}.conf`),
				"utf8",
			);
			expect(text, real).toContain("[Service]");
			// `-` the stop of a unit that is not running is not an error, `+` it runs as root (the unit's user may not stop units)
			expect(directives(text, "ExecStartPre"), real).toEqual([
				`-+/usr/bin/systemctl stop ${name}`,
			]);
		}
	});

	test("the file arrives as a credential (/etc/neo is closed to neo-dns) and dnsmasq reads only that", async () => {
		for (const [name, , file] of PAIRS) {
			const t = await unit(name);
			expect(directives(t, "LoadCredential"), name).toEqual([
				`${file}:/etc/neo/unlock-dns/${file}`,
			]);
			expect(directives(t, "ExecStart"), name).toEqual([
				`/usr/sbin/dnsmasq --keep-in-foreground --conf-file=%d/${file} --pid-file=`,
			]);
			expect(directives(t, "User")).toEqual(["neo-dns"]);
			expect(directives(t, "Group")).toEqual(["neo-dns"]);
			// no path of the encrypted volume is named as read-only (a missing one would fail the unit while locked)
			expect(directives(t, "ReadOnlyPaths"), name).toEqual([]);
		}
	});

	test("the sandbox is the real unit's, apart from the credential and the hidden /etc/neo", async () => {
		const SKIP = new Set([
			"Description",
			"ConditionPathExists",
			"ConditionPathIsMountPoint",
			"Before",
			"After",
			"Wants",
			"LoadCredential",
			"ExecStart",
			"ReadOnlyPaths",
			"InaccessiblePaths",
			"WantedBy",
			"Documentation",
		]);
		const keys = (text: string) =>
			text
				.split("\n")
				.filter((l) => /^[A-Z][A-Za-z]+=/.test(l))
				.filter((l) => !SKIP.has(l.slice(0, l.indexOf("="))))
				.sort();
		for (const [name, real] of PAIRS)
			expect(keys(await unit(name)), name).toEqual(keys(await unit(real)));
	});

	test("it names no stack, VM or share", async () => {
		for (const [name] of PAIRS)
			expect(await unit(name), name).not.toMatch(/\/mnt\/neo\/|mnt-neo-[a-z]/);
	});
});

import {
	chmodSync,
	existsSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	CANARIES,
	FakeHost,
	HOOK,
	type HostOptions,
	KERNEL,
	UUID,
} from "./preboot-hook-fixture.js";

// install/preboot/hooks/neo-preboot: the initramfs-tools hook that builds the unlock environment into every image. It copies only what the
// allow-list names, and when a piece is missing it fails, so that update-initramfs keeps the previous (good) image.

let h: FakeHost;
afterEach(() => h?.cleanup());

const host = (o: HostOptions = {}) => {
	h = new FakeHost(o);
	return h;
};
const run = (extra: Record<string, string> = {}) => h.sh(HOOK, [], extra);

const ALL_FILES = [
	"etc/ssl/certs/ca-certificates.crt",
	"neo-preboot/bin/node",
	"neo-preboot/conf.json",
	"neo-preboot/dns/lan.conf",
	"neo-preboot/dns/ts.conf",
	"neo-preboot/package.json",
	"neo-preboot/preboot/console.js",
	"neo-preboot/preboot/main.js",
	"neo-preboot/preboot/opener.js",
	"neo-preboot/preboot/page-main.js",
	"neo-preboot/preboot/paths.js",
	"neo-preboot/preboot/ssh-menu-main.js",
	"neo-preboot/ssh-menu",
	"neo-preboot/statelock/addresses.js",
	"neo-preboot/statelock/header-backup.js",
	"neo-preboot/statelock/page.js",
	"neo-preboot/statelock/rate.js",
	"neo-preboot/statelock/recovery.js",
	"neo-preboot/tls/cert.pem",
	"neo-preboot/tls/key.pem",
	"neo-preboot/ts/tailscaled.state",
	"root-AbC123/.ssh/authorized_keys",
	"usr/sbin/cryptsetup",
	"usr/sbin/dnsmasq",
	"usr/sbin/tailscaled",
];

const INCOMPLETE = (item: string) =>
	`neo-preboot: the unlock environment would be incomplete: ${item}; the previous image is kept`;

describe("the hook, prerequisites", () => {
	test("`prereqs` says it runs after dropbear-initramfs' hook", () => {
		host();
		const r = h.sh(HOOK, ["prereqs"]);
		expect(r.status).toBe(0);
		expect(r.stdout.trim()).toBe("dropbear");
	});
});

describe("the hook, dormant", () => {
	test("without /etc/neo/preboot.conf it copies nothing and succeeds", () => {
		host();
		h.remove("etc/neo/preboot.conf");
		const before = h.imageFiles();
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(h.imageFiles()).toEqual(before);
		expect(h.calls()).toEqual([]);
	});
});

describe("the hook, a complete host", () => {
	test("copies exactly the allow-list and nothing else", () => {
		host();
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(h.imageFiles()).toEqual(ALL_FILES);
	});

	test("every copied file matches an `allow` line of allow-list.txt", () => {
		host({ tailscale: "host", inplace: true });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		const allow = readFileSync(
			join(process.cwd(), "install/preboot/allow-list.txt"),
			"utf8",
		)
			.split("\n")
			.filter((l) => l.startsWith("allow "))
			.map((l) => l.slice(6).trim());
		const toRegex = (g: string) =>
			new RegExp(
				`^${g.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`,
			);
		const rules = allow.map(toRegex);
		const stray = h.imageFiles().filter((f) => !rules.some((re) => re.test(f)));
		expect(stray).toEqual([]);
	});

	test("modes: the TLS key and the Tailscale state are 0600, the menu is executable", () => {
		host();
		run();
		expect(h.imageMode("neo-preboot/tls/key.pem")).toBe(0o600);
		expect(h.imageMode("neo-preboot/ts/tailscaled.state")).toBe(0o600);
		expect(h.imageMode("neo-preboot/ssh-menu") & 0o111).toBe(0o111);
	});

	test("the Node behind the links of the release is in the image once, not a second time at its resolved path (found by the QEMU proof E1)", () => {
		host();
		run();
		const files = h.imageFiles();
		expect(files).toContain("neo-preboot/bin/node");
		expect(files.filter((f) => f.startsWith("opt/"))).toEqual([]);
	});

	test("the node binary, cryptsetup and tailscaled come in through copy_exec; the NIC driver and dm_crypt are added as modules", () => {
		host();
		run();
		const calls = h.calls().join("\n");
		expect(calls).toMatch(
			/copy_exec .*opt\/neo\/node-v26\.15\.0\/bin\/node \/neo-preboot\/bin\/node/,
		);
		expect(calls).toMatch(
			/copy_exec .*usr\/sbin\/cryptsetup \/usr\/sbin\/cryptsetup/,
		);
		expect(calls).toMatch(
			/copy_exec .*usr\/sbin\/tailscaled \/usr\/sbin\/tailscaled/,
		);
		expect(calls).toMatch(
			/copy_exec .*usr\/sbin\/dnsmasq \/usr\/sbin\/dnsmasq/,
		);
		expect(calls).not.toMatch(/copy_exec .*\/tailscale( |$)/); // no CLI in the lean image
		expect(calls).not.toMatch(/copy_exec .*\/ip( |$)/);
		const modules = h.calls().filter((c) => c.startsWith("manual_add_modules"));
		const flat = modules.join(" ");
		for (const m of ["dm_crypt", "dm_mod", "tun", "virtio_net"])
			expect(flat).toContain(m);
	});

	test("conf.json carries the partition, the layout and the interface, and nothing secret", () => {
		host();
		run();
		const conf = JSON.parse(h.image("neo-preboot/conf.json"));
		expect(conf).toMatchObject({
			version: 1,
			partUuid: UUID,
			mapper: "neo-root",
			layout: "fresh",
			sshPort: 2222,
			tailscale: "host",
			iface: "enp0s2",
		});
		expect(h.image("neo-preboot/package.json").trim()).toBe(
			'{"type":"module"}',
		);
	});

	test("the ssh menu wrapper starts the menu with the image's node", () => {
		host();
		run();
		expect(h.image("neo-preboot/ssh-menu")).toBe(
			"#!/bin/sh\nexec /neo-preboot/bin/node /neo-preboot/preboot/ssh-menu-main.js\n",
		);
	});

	test("the authorized keys of the unlock ssh replace what dropbear-initramfs put there", () => {
		host();
		run();
		const keys = h.image("root-AbC123/.ssh/authorized_keys");
		expect(keys).toContain('command="/neo-preboot/ssh-menu"');
		expect(keys).not.toContain("from dropbear-initramfs");
	});

	// review of the merge fix, n1: `neo-preboot refresh` must know which keys an image really got, whoever built it
	test("the keys that went into the image are noted, added to those of earlier builds", () => {
		host();
		h.put("var/lib/neo-preboot/keys.seen", "an earlier build\n");
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).not.toContain("could not be noted");
		expect(
			readFileSync(join(h.root, "var/lib/neo-preboot/keys.seen"), "utf8"),
		).toBe(`an earlier build\n${h.image("root-AbC123/.ssh/authorized_keys")}`);
	});

	// review of n1 to n7, m5: a record that misses an image would be trusted by `neo-preboot refresh`
	test("a record the keys cannot be added to is taken away, both files", () => {
		host();
		h.put("var/lib/neo-preboot/keys.seen", "an earlier build\n", 0o400);
		h.put("var/lib/neo-preboot/keys.older", "an earlier build\n");
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("could not be noted");
		expect(existsSync(join(h.root, "var/lib/neo-preboot/keys.seen"))).toBe(
			false,
		);
		expect(existsSync(join(h.root, "var/lib/neo-preboot/keys.older"))).toBe(
			false,
		);
	});

	// m6: mkinitramfs runs with umask 022, and whoever can open the lock of check.json can hold every later build and check
	test.each([
		["made by the hook", false],
		["there already, readable by everyone", true],
	])("the lock of the check, %s, is root's alone", (_name, there) => {
		host();
		if (there) h.put("run/neo-preboot-check.lock", "", 0o644);
		expect(run().status).toBe(0);
		expect(
			statSync(join(h.root, "run/neo-preboot-check.lock")).mode & 0o777,
		).toBe(0o600);
	});

	test("the DNS configs lose their user and group (the initramfs has no `dnsmasq` user) and run as root", () => {
		host();
		run();
		const lan = h.image("neo-preboot/dns/lan.conf");
		expect(lan).not.toMatch(/^user=dnsmasq/m);
		expect(lan).not.toMatch(/^group=/m);
		expect(lan).toMatch(/^user=root$/m);
		expect(lan).toContain("host-record=neo.example.com,192.168.1.2");
	});

	test("files that must not be in an image are never copied, and no secret ends up in one", () => {
		host();
		run();
		const files = h.imageFiles();
		for (const f of files) {
			expect(f).not.toMatch(/recovery-key|recovery-code|\/recovery\//);
			expect(f).not.toMatch(/neo\.env/);
			expect(f).not.toMatch(/^(var|srv|home|root)\//);
			expect(f).not.toMatch(/statelock\/web\.js|\.test\.js/);
			expect(f).not.toMatch(/ssh_host_/);
		}
		const text = files.map((f) => h.image(f)).join("\n");
		for (const [name, canary] of Object.entries(CANARIES))
			expect(text, name).not.toContain(canary);
	});

	test("the host's own Tailscale state is never the one that is copied", () => {
		host();
		run();
		expect(h.image("neo-preboot/ts/tailscaled.state")).toContain("unlock node");
		expect(h.image("neo-preboot/ts/tailscaled.state")).not.toContain(
			CANARIES.hostTailscale,
		);
	});
});

describe("the hook, options", () => {
	test("tailscale=off: no tailscaled, no state, no CA bundle", () => {
		host({ tailscale: "off" });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		const files = h.imageFiles();
		expect(files).not.toContain("usr/sbin/tailscaled");
		expect(files).not.toContain("neo-preboot/ts/tailscaled.state");
		expect(files).not.toContain("etc/ssl/certs/ca-certificates.crt");
		expect(JSON.parse(h.image("neo-preboot/conf.json")).tailscale).toBe("off");
	});

	test("no DNS configs from neod: no dnsmasq and no dns folder", () => {
		host({ dns: false });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(
			h
				.imageFiles()
				.some((f) => f.includes("dnsmasq") || f.includes("neo-preboot/dns")),
		).toBe(false);
	});

	const INPLACE_TOOLS = [
		"e2fsck",
		"resize2fs",
		"tune2fs",
		"sfdisk",
		"partx",
		"mkfs.ext4",
		"blkid",
		"wipefs",
		"cmp",
	];
	const INPLACE_FILES = [
		"neo-preboot/inplace-boot.sh",
		"neo-preboot/inplace-journal.sh",
		"neo-preboot/inplace.env",
	];

	test("an in-place request on the ESP adds the tools of the split and encrypt steps, the two scripts and the ESP's PARTUUID", () => {
		host({ inplace: true });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		const files = h.imageFiles();
		for (const t of INPLACE_TOOLS) expect(files, t).toContain(`usr/sbin/${t}`);
		for (const f of INPLACE_FILES) expect(files, f).toContain(f);
		expect(h.image("neo-preboot/inplace.env")).toBe(
			"ESP_PARTUUID=11111111-2222-4333-8444-555555555555\n",
		);
		expect(h.imageMode("neo-preboot/inplace-boot.sh")).toBe(0o755);
	});

	test("without an in-place request those tools are not in the image", () => {
		host();
		run();
		for (const t of INPLACE_TOOLS)
			expect(h.imageFiles()).not.toContain(`usr/sbin/${t}`);
		for (const f of INPLACE_FILES) expect(h.imageFiles()).not.toContain(f);
	});

	test.each([
		"encrypt-requested",
		"encrypt-initializing",
		"encrypt-running",
		"split-resizing",
		"split-partitioning",
	])("the step %s keeps the in-place tools in the image", (step) => {
		host({ inplace: true, step });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(h.imageFiles()).toContain("usr/sbin/resize2fs");
		expect(h.imageFiles()).toContain("neo-preboot/inplace-boot.sh");
		expect(h.imageFiles()).toContain("neo-preboot/bin/node");
	});

	test.each([
		"split-done",
		"split-finished",
		"split-refused",
		"encrypt-finished",
		"encrypt-refused",
	])("the step %s adds nothing to the image of an encrypted host", (step) => {
		host({ inplace: true, step });
		const r = run();
		expect(r.status, r.stderr).toBe(0);
		expect(h.imageFiles()).toEqual(ALL_FILES);
	});

	describe("a host that is not encrypted yet, at a split step", () => {
		test("gets the split alone: the tools, the scripts and nothing of the unlock environment", () => {
			host({ inplace: true, noConf: true });
			const r = run();
			expect(r.status, r.stderr).toBe(0);
			expect(h.imageFiles()).toEqual(
				[
					...INPLACE_FILES,
					...INPLACE_TOOLS.map((t) => `usr/sbin/${t}`),
					// dropbear-initramfs' own file, as it was
					"root-AbC123/.ssh/authorized_keys",
				].sort(),
			);
			expect(h.image("root-AbC123/.ssh/authorized_keys")).toBe(
				"# from dropbear-initramfs\n",
			);
		});
		test("needs none of the unlock inputs (no keys, no certificate, no dropbear folder)", () => {
			host({ inplace: true, noConf: true });
			h.remove("etc/neo/preboot");
			h.remove("etc/neo/unlock-tls");
			h.remove("opt/neo/current");
			const r = run();
			expect(r.status, r.stderr).toBe(0);
		});
		test("fails the build when a tool or the ESP's PARTUUID is missing", () => {
			host({ inplace: true, noConf: true });
			h.remove("usr/sbin/partx");
			expect(run().stderr).toContain(INCOMPLETE("the in-place tool partx"));
			host({ inplace: true, noConf: true });
			h.put("boot/efi/EFI/neod/inplace.json", '{"step":"split-requested"}\n');
			expect(run().stderr).toContain(
				INCOMPLETE("the PARTUUID of the ESP in the step record"),
			);
		});
		test("at any other step the host stays plain: the hook is dormant", () => {
			for (const step of [
				"split-done",
				"split-finished",
				"encrypt-requested",
			]) {
				host({ inplace: true, noConf: true, step });
				const r = run();
				expect(r.status, r.stderr).toBe(0);
				expect(h.imageFiles()).toEqual(["root-AbC123/.ssh/authorized_keys"]);
				h.cleanup();
			}
		});
	});

	test("a missing in-place tool fails the build", () => {
		host({ inplace: true });
		h.remove("usr/sbin/resize2fs");
		const r = run();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(INCOMPLETE("the in-place tool resize2fs"));
	});

	test("a stray NEO_PREBOOT_ variable is refused outside the tests", () => {
		host();
		const r = run({ NEO_CONV_TESTING: "" });
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("NEO_PREBOOT_");
		expect(h.imageFiles()).toEqual(["root-AbC123/.ssh/authorized_keys"]);
	});
});

describe("the hook fails the build, with the exact message, when a piece is missing", () => {
	const cases: [string, string, (x: FakeHost) => void, HostOptions?][] = [
		[
			"the node binary",
			"the neod node binary",
			(x) => x.remove("opt/neo/current/node/bin/node"),
		],
		[
			"main.js",
			"the preboot program files",
			(x) => x.remove("opt/neo/current/app/dist/preboot/main.js"),
		],
		[
			"page-main.js",
			"the preboot program files",
			(x) => x.remove("opt/neo/current/app/dist/preboot/page-main.js"),
		],
		[
			"ssh-menu-main.js",
			"the preboot program files",
			(x) => x.remove("opt/neo/current/app/dist/preboot/ssh-menu-main.js"),
		],
		[
			"statelock/recovery.js",
			"the preboot program files",
			(x) => x.remove("opt/neo/current/app/dist/statelock/recovery.js"),
		],
		[
			"statelock/page.js",
			"the preboot program files",
			(x) => x.remove("opt/neo/current/app/dist/statelock/page.js"),
		],
		[
			"the TLS certificate",
			"the TLS certificate",
			(x) => x.remove("etc/neo/unlock-tls/cert.pem"),
		],
		[
			"the TLS key",
			"the TLS key",
			(x) => x.remove("etc/neo/unlock-tls/key.pem"),
		],
		[
			"authorized_keys",
			"an authorized ssh key",
			(x) => x.remove("etc/neo/preboot/authorized_keys"),
		],
		[
			"an empty authorized_keys",
			"an authorized ssh key",
			(x) => x.put("etc/neo/preboot/authorized_keys", "# nothing\n", 0o600),
		],
		[
			"a key without the forced menu",
			"authorized ssh keys that all force the unlock menu",
			(x) =>
				x.put(
					"etc/neo/preboot/authorized_keys",
					"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample user@neo-host\n",
					0o600,
				),
		],
		[
			"a key with another forced command",
			"authorized ssh keys that all force the unlock menu",
			(x) =>
				x.put(
					"etc/neo/preboot/authorized_keys",
					'command="/bin/sh" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample user@neo-host\n',
					0o600,
				),
		],
		["net.env", "net.env", (x) => x.remove("etc/neo/preboot/net.env")],
		[
			"an interface name in net.env that is not a name",
			"net.env",
			(x) =>
				x.put(
					"etc/neo/preboot/net.env",
					"IFACE=eth0;reboot\nMODE=dhcp\n",
					0o600,
				),
		],
		["cryptsetup", "cryptsetup", (x) => x.remove("usr/sbin/cryptsetup")],
		[
			"the dm_crypt module",
			"the dm_crypt kernel module",
			(x) => x.remove(`lib/modules/${KERNEL}`),
		],
		[
			"the Tailscale state",
			"the Tailscale state of the unlock node",
			(x) => x.remove("etc/neo/preboot/ts-unlock/tailscaled.state"),
		],
		["tailscaled", "tailscaled", (x) => x.remove("usr/sbin/tailscaled")],
		[
			"the NIC driver",
			"the network driver of enp0s2",
			(x) => x.remove("sys/class/net/enp0s2/device/driver/module"),
		],
		[
			"a valid preboot.conf",
			"a valid /etc/neo/preboot.conf",
			(x) => x.put("etc/neo/preboot.conf", '{ "version": 2 }\n'),
		],
		[
			"the folder dropbear-initramfs makes",
			"the files of dropbear-initramfs",
			(x) => x.remove("../image/root-AbC123"),
		],
	];

	test.each(cases)("%s", (_name, item, mutate, opts) => {
		host(opts);
		mutate(h);
		const r = run();
		expect(r.status, r.stderr).toBe(1);
		expect(r.stderr).toContain(INCOMPLETE(item));
	});

	test("a Tailscale state is not needed when tailscale=off", () => {
		host({ tailscale: "off" });
		h.remove("etc/neo/preboot/ts-unlock/tailscaled.state");
		h.remove("usr/sbin/tailscaled");
		expect(run().status).toBe(0);
	});
});

describe("a hook that fails says so to neo-preboot (E9: check.json, Home and the reboot guard)", () => {
	const recorder = () => {
		const bin = join(h.bin, "neo-preboot");
		writeFileSync(
			bin,
			`#!/bin/sh\nprintf '%s|' "$@" >>"${join(h.state, "recorded")}"\n`,
		);
		chmodSync(bin, 0o755);
		return { NEO_PREBOOT_BIN: bin };
	};
	const recorded = () => {
		try {
			return readFileSync(join(h.state, "recorded"), "utf8");
		} catch {
			return "";
		}
	};

	test("the missing piece is what it records", () => {
		host();
		const env = recorder();
		h.remove("etc/neo/preboot/authorized_keys");
		const r = run(env);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(INCOMPLETE("an authorized ssh key"));
		expect(recorded()).toBe("build-failed|an authorized ssh key|");
	});

	test("a build that works records nothing", () => {
		host();
		const env = recorder();
		expect(run(env).status).toBe(0);
		expect(recorded()).toBe("");
	});
});

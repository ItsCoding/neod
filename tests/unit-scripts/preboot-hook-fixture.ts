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
import { dirname, join, relative } from "node:path";
import { TEST_BASH } from "./test-bash.js";

// A fake host for the initramfs-tools hook and the boot scripts of install/preboot: a root folder with every input the hook reads, command stand-ins
// (tests/unit-scripts/bin/preboot) and a fake image folder ($DESTDIR). Nothing here touches the real system.

const REPO = process.cwd();
export const HOOK = join(REPO, "install/preboot/hooks/neo-preboot");
export const SCRIPTS = join(REPO, "install/preboot/scripts");
const LIB = join(REPO, "install/preboot/lib.sh");
const BIN = join(REPO, "tests/unit-scripts/bin/preboot");

export const UUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
export const KERNEL = "6.12.0-test-amd64";
export const KEY_LINE =
	'command="/neo-preboot/ssh-menu",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample user@neo-host';
/** Strings that must never reach an image. */
export const CANARIES = {
	recoveryKey: "CANARY-RECOVERY-KEY-1",
	recoveryCode: "CANARY-RECOVERY-CODE-2",
	neoEnv: "CANARY-NEO-ENV-3",
	varLibNeo: "CANARY-VAR-LIB-NEO-4",
	srv: "CANARY-SRV-5",
	home: "CANARY-HOME-6",
	root: "CANARY-ROOT-7",
	hostTailscale: "CANARY-HOST-TAILSCALE-STATE-8",
	hostKey: "CANARY-HOST-SSH-KEY-9",
};

export interface HostOptions {
	tailscale?: "host" | "off";
	dns?: boolean;
	iface?: string;
	inplace?: boolean;
	/** the step of the in-place record (with `inplace`); default split-requested */
	step?: string;
	/** no /etc/neo/preboot.conf: a host that is not encrypted yet */
	noConf?: boolean;
}

export class FakeHost {
	readonly dir = mkdtempSync(join(tmpdir(), "neo-pb-hook-"));
	readonly root = join(this.dir, "root");
	readonly dest = join(this.dir, "image");
	readonly state = join(this.dir, "state");
	readonly bin = join(this.dir, "bin");
	readonly opts: Required<HostOptions>;

	constructor(opts: HostOptions = {}) {
		this.opts = {
			tailscale: opts.tailscale ?? "host",
			dns: opts.dns ?? true,
			iface: opts.iface ?? "enp0s2",
			inplace: opts.inplace ?? false,
			step: opts.step ?? "split-requested",
			noConf: opts.noConf ?? false,
		};
		for (const d of [this.root, this.dest, join(this.state, "fx"), this.bin])
			mkdirSync(d, { recursive: true });
		for (const name of [
			"ip",
			"modprobe",
			"mknod",
			"tailscaled",
			"dnsmasq",
			"node",
			"sleep",
			"mkdir-stub",
			"flock",
		])
			symlinkSync(join(BIN, "stub"), join(this.bin, name));
		writeFileSync(join(this.state, "calls"), "");
		this.populate();
	}

	path(p: string): string {
		return join(this.root, p);
	}

	put(p: string, text = "x\n", mode = 0o644): void {
		const f = this.path(p);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		chmodSync(f, mode);
	}

	remove(p: string): void {
		rmSync(this.path(p), { recursive: true, force: true });
	}

	private populate(): void {
		const { tailscale, iface } = this.opts;
		// the preboot config, written by the real library
		mkdirSync(this.path("etc/neo"), { recursive: true });
		const w = spawnSync(
			TEST_BASH,
			[
				"-c",
				'. "$1"; pb_conf_write "$2" "$3" "$4" "$5"',
				"bash",
				LIB,
				this.path("etc/neo/preboot.conf"),
				UUID,
				this.opts.inplace ? "inplace" : "fresh",
				tailscale,
			],
			{
				env: {
					PATH: process.env.PATH,
					NEO_CONV_TESTING: "1",
					NEO_CONV_NOW: "1766300000",
				},
				encoding: "utf8",
			},
		);
		if (w.status !== 0) throw new Error(`pb_conf_write: ${w.stderr}`);
		this.put("etc/neo/preboot/authorized_keys", `${KEY_LINE}\n`, 0o600);
		this.put("etc/neo/preboot/net.env", `IFACE=${iface}\nMODE=dhcp\n`, 0o600);
		this.put(
			"etc/neo/preboot/ts-unlock/tailscaled.state",
			"tailscaled state of the unlock node\n",
			0o600,
		);
		this.put(
			"etc/neo/unlock-tls/cert.pem",
			"-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----\n",
		);
		this.put(
			"etc/neo/unlock-tls/key.pem",
			"-----BEGIN PRIVATE KEY-----\nexample\n-----END PRIVATE KEY-----\n",
			0o600,
		);
		if (this.opts.dns) {
			this.put(
				"etc/neo/unlock-dns/lan.conf",
				"# neo\nuser=dnsmasq\ngroup=dnsmasq\nport=53\nbind-dynamic\nlisten-address=192.168.1.2\nhost-record=neo.example.com,192.168.1.2\n",
			);
			this.put(
				"etc/neo/unlock-dns/ts.conf",
				"# neo\nuser=dnsmasq\ngroup=dnsmasq\nport=53\nlisten-address=100.64.0.3\nhost-record=neo.example.com,100.64.0.3\n",
			);
		}
		// things that must never be copied
		this.put(
			"etc/neo/preboot/recovery/recovery-key",
			`${CANARIES.recoveryKey}\n`,
			0o600,
		);
		this.put(
			"etc/neo/preboot/recovery/neo-recovery-code",
			`${CANARIES.recoveryCode}\n`,
			0o600,
		);
		this.put("etc/neo/neo.env", `SECRET=${CANARIES.neoEnv}\n`, 0o600);
		this.put("var/lib/neo/neo.db", `${CANARIES.varLibNeo}\n`);
		this.put(
			"var/lib/tailscale/tailscaled.state",
			`${CANARIES.hostTailscale}\n`,
			0o600,
		);
		this.put("srv/stacks/secret-stack/compose.yaml", `${CANARIES.srv}\n`);
		this.put("home/user/notes.txt", `${CANARIES.home}\n`);
		this.put("root/.bash_history", `${CANARIES.root}\n`);
		this.put("etc/ssh/ssh_host_ed25519_key", `${CANARIES.hostKey}\n`, 0o600);
		// programs and the neod release
		// the Node 26 layout: the Node is a folder of /opt/neo, the release links to it, `current` links to the release (all relative)
		this.put("opt/neo/node-v26.15.0/bin/node", "#!/bin/sh\nexit 0\n", 0o755);
		mkdirSync(join(this.root, "opt/neo/releases/r1"), { recursive: true });
		symlinkSync(
			"../../node-v26.15.0",
			join(this.root, "opt/neo/releases/r1/node"),
		);
		symlinkSync("releases/r1", join(this.root, "opt/neo/current"));
		for (const f of [
			"main",
			"page-main",
			"ssh-menu-main",
			"opener",
			"console",
			"paths",
		])
			this.put(`opt/neo/current/app/dist/preboot/${f}.js`, `// ${f}\n`);
		this.put(
			"opt/neo/current/app/dist/preboot/imports.test.js",
			"// must not be copied\n",
		);
		for (const f of ["recovery", "header-backup", "rate", "addresses", "page"])
			this.put(`opt/neo/current/app/dist/statelock/${f}.js`, `// ${f}\n`);
		this.put(
			"opt/neo/current/app/dist/statelock/web.js",
			"// must not be copied: imports fastify\n",
		);
		for (const t of [
			"cryptsetup",
			"tailscaled",
			"dnsmasq",
			"e2fsck",
			"resize2fs",
			"sfdisk",
			"mkfs.ext4",
			"blkid",
			"wipefs",
			"tune2fs",
			"partx",
			"cmp",
		])
			this.put(`usr/sbin/${t}`, `#!/bin/sh\n# ${t}\n`, 0o755);
		this.put("etc/ssl/certs/ca-certificates.crt", "# ca bundle\n");
		// kernel modules and the NIC driver
		this.put(
			`lib/modules/${KERNEL}/kernel/drivers/md/dm-crypt.ko.xz`,
			"module",
		);
		mkdirSync(this.path("sys/module/virtio_net"), { recursive: true });
		mkdirSync(this.path(`sys/class/net/${iface}/device/driver`), {
			recursive: true,
		});
		symlinkSync(
			this.path("sys/module/virtio_net"),
			this.path(`sys/class/net/${iface}/device/driver/module`),
		);
		// what dropbear-initramfs' own hook already made in the image
		mkdirSync(join(this.dest, "root-AbC123", ".ssh"), { recursive: true });
		writeFileSync(
			join(this.dest, "root-AbC123", ".ssh", "authorized_keys"),
			"# from dropbear-initramfs\n",
		);
		if (this.opts.inplace)
			this.put(
				"boot/efi/EFI/neod/inplace.json",
				`{"step":"${this.opts.step}","espPartUuid":"11111111-2222-4333-8444-555555555555"}\n`,
			);
		if (this.opts.noConf) this.remove("etc/neo/preboot.conf");
	}

	env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
		return {
			PATH: `${this.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			NEO_CONV_TESTING: "1",
			NEO_PREBOOT_ROOT: this.root,
			NEO_PREBOOT_HOOK_FUNCTIONS: join(BIN, "hook-functions"),
			NEO_PREBOOT_FUNCTIONS: join(BIN, "initramfs-functions"),
			NEO_PREBOOT_LIB_DIR: join(REPO, "install/preboot"),
			STUB_STATE: this.state,
			DESTDIR: this.dest,
			version: KERNEL,
			...extra,
		};
	}

	/** Runs a script of install/preboot under dash when there is one (the initramfs has busybox ash), else sh. */
	sh(script: string, args: string[] = [], extra: Record<string, string> = {}) {
		const shell =
			existsSync("/usr/bin/dash") || existsSync("/bin/dash") ? "dash" : "sh";
		const r = spawnSync(shell, [script, ...args], {
			env: this.env(extra),
			encoding: "utf8",
		});
		return { status: r.status, stdout: r.stdout, stderr: r.stderr };
	}

	calls(): string[] {
		return readFileSync(join(this.state, "calls"), "utf8")
			.split("\n")
			.filter(Boolean);
	}

	setFx(name: string, text: string): void {
		writeFileSync(join(this.state, "fx", name), text);
	}

	/** Every file and symlink under the image, relative, sorted. */
	imageFiles(): string[] {
		const out: string[] = [];
		const walk = (d: string) => {
			for (const e of readdirSync(d, { withFileTypes: true })) {
				const p = join(d, e.name);
				if (e.isDirectory()) walk(p);
				else out.push(relative(this.dest, p));
			}
		};
		walk(this.dest);
		return out.sort();
	}

	imageMode(p: string): number {
		return statSync(join(this.dest, p)).mode & 0o777;
	}

	image(p: string): string {
		return readFileSync(join(this.dest, p), "utf8");
	}

	cleanup(): void {
		rmSync(this.dir, { recursive: true, force: true });
	}
}

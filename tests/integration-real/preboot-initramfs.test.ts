import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, ok, root, run, sh, skipRealHost } from "./helpers.js";

// The unlock environment's hook against the REAL mkinitramfs of Debian 13 in the dev target (the one real host a test may touch): the allow-list
// ends up in the image and nothing forbidden does, and a missing input makes update-initramfs fail and keep the previous image. The inputs are in a
// fake root (NEO_PREBOOT_ROOT, honoured only with NEO_CONV_TESTING=1); programs are real binaries (/bin/true stands in for node and tailscaled).
// Not covered here: the programs RUNNING inside the initramfs (QEMU, install/preboot/SPIKE.md and MUST-PROVE).

const MINUTES = 60_000;
const WORK = "/var/tmp/neo-preboot-it";
const FAKE = `${WORK}/root`;
const IMAGE = `${WORK}/neo-test.img`;
const PRE = join(root, "install/preboot");
const CANARY = "CANARY-PREBOOT-RECOVERY-KEY-7f3a";
const ENV = ["env", "NEO_CONV_TESTING=1", `NEO_PREBOOT_ROOT=${FAKE}`];
const KEY =
	'command="/neo-preboot/ssh-menu",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexampleexampleexampleexampleexampleexample user@neo-host';

let kver = "";
// what the target had before beforeAll installed anything; undefined: beforeAll did not get that far
let before:
	| { meta: string; kernels: string[]; rebootWaits: boolean }
	| undefined;

// the linux-image-* packages dpkg has anything of, half-installed ones and left config files too
const kernelPackages = () =>
	// biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query format, not a template
	ok(["dpkg-query", "-W", "-f=${Package}\\n"])
		.split("\n")
		.filter((p) => p.startsWith("linux-image-"));

const cp = (from: string, to: string) =>
	execFileSync("docker", ["cp", from, `${container}:${to}`]);
const listing = (image: string) =>
	ok(["lsinitramfs", image]).split("\n").filter(Boolean);

function buildInputs(opts: { key?: boolean } = {}) {
	const lines = [
		`set -euo pipefail`,
		`rm -rf ${FAKE}`,
		`mkdir -p ${FAKE}/etc/neo/preboot/ts-unlock ${FAKE}/etc/neo/preboot/recovery ${FAKE}/etc/neo/unlock-tls ${FAKE}/etc/ssl/certs`,
		`mkdir -p ${FAKE}/opt/neo/current/node/bin ${FAKE}/opt/neo/current/app/dist/preboot ${FAKE}/opt/neo/current/app/dist/statelock`,
		`mkdir -p ${FAKE}/var/lib/neo ${FAKE}/sys/module/virtio_net ${FAKE}/sys/class/net/eth0/device/driver`,
		// the config, written by the library the tools use
		`NEO_CONV_TESTING=1 NEO_CONV_NOW=1766300000 bash -c '. /var/tmp/neo-preboot-lib/lib.sh; pb_conf_write ${FAKE}/etc/neo/preboot.conf 0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0 fresh host'`,
		`printf '%s\\n' '${KEY}' > ${FAKE}/etc/neo/preboot/authorized_keys`,
		`printf 'IFACE=eth0\\nMODE=dhcp\\n' > ${FAKE}/etc/neo/preboot/net.env`,
		`echo 'state of the unlock node' > ${FAKE}/etc/neo/preboot/ts-unlock/tailscaled.state`,
		`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${FAKE}/etc/neo/unlock-tls/key.pem -out ${FAKE}/etc/neo/unlock-tls/cert.pem -subj /CN=neo.example.com -days 2 2>/dev/null`,
		`cp /etc/ssl/certs/ca-certificates.crt ${FAKE}/etc/ssl/certs/ca-certificates.crt || echo '# ca' > ${FAKE}/etc/ssl/certs/ca-certificates.crt`,
		`cp /bin/true ${FAKE}/opt/neo/current/node/bin/node`,
		`mkdir -p ${FAKE}/usr/sbin && cp /bin/true ${FAKE}/usr/sbin/tailscaled && cp /usr/sbin/cryptsetup ${FAKE}/usr/sbin/cryptsetup`,
		`for f in main page-main ssh-menu-main opener; do echo "// $f" > ${FAKE}/opt/neo/current/app/dist/preboot/$f.js; done`,
		`for f in recovery header-backup rate addresses page; do echo "// $f" > ${FAKE}/opt/neo/current/app/dist/statelock/$f.js; done`,
		`ln -s ${FAKE}/sys/module/virtio_net ${FAKE}/sys/class/net/eth0/device/driver/module`,
		// things that must never reach an image
		`echo ${CANARY} > ${FAKE}/etc/neo/preboot/recovery/recovery-key`,
		`echo ${CANARY} > ${FAKE}/etc/neo/neo.env`,
		`echo ${CANARY} > ${FAKE}/var/lib/neo/neo.db`,
	];
	if (opts.key === false)
		lines.push(`rm -f ${FAKE}/etc/neo/unlock-tls/key.pem`);
	sh(lines.join("\n"));
}

describe.skipIf(skipRealHost)(
	"the unlock environment in a real initramfs",
	() => {
		beforeAll(() => {
			const arch = ok(["dpkg", "--print-architecture"]).trim();
			const missing = run([
				"dpkg-query",
				"-W",
				"initramfs-tools",
				"cryptsetup-initramfs",
				"dropbear-initramfs",
				`linux-image-${arch}`,
			]);
			before = {
				meta: `linux-image-${arch}`,
				kernels: kernelPackages(),
				rebootWaits: run(["test", "-e", "/run/reboot-required"]).status === 0,
			};
			if (missing.status !== 0) {
				const r = run(
					[
						"bash",
						"-c",
						`DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends initramfs-tools cryptsetup cryptsetup-initramfs dropbear-initramfs linux-image-${arch} zstd openssl`,
					],
					undefined,
					15 * MINUTES,
				);
				if (r.status !== 0) throw new Error(`apt-get failed: ${r.err}`);
			}
			kver = ok(["bash", "-c", "ls /lib/modules | sort -V | tail -n 1"]).trim();
			sh(
				`rm -rf ${WORK} /var/tmp/neo-preboot-lib && mkdir -p ${WORK} /var/tmp/neo-preboot-lib`,
			);
			for (const f of [
				"lib.sh",
				"inplace-lib.sh",
				"inplace-journal.sh",
				"ensure.sh",
				"neo-preboot",
				"allow-list.txt",
			])
				cp(join(PRE, f), `/var/tmp/neo-preboot-lib/${f}`);
			cp(
				join(root, "install/tools/state-lock/common.sh"),
				"/var/tmp/neo-preboot-lib/common.sh",
			);
			cp(
				join(PRE, "hooks/neo-preboot"),
				"/etc/initramfs-tools/hooks/neo-preboot",
			);
			for (const phase of ["init-premount", "local-top", "init-bottom"]) {
				sh(`mkdir -p /etc/initramfs-tools/scripts/${phase}`);
				cp(
					join(PRE, `scripts/${phase}/neo-preboot`),
					`/etc/initramfs-tools/scripts/${phase}/neo-preboot`,
				);
			}
			sh(
				"chmod 0755 /etc/initramfs-tools/hooks/neo-preboot /etc/initramfs-tools/scripts/*/neo-preboot",
			);
		}, 20 * MINUTES);

		afterAll(() => {
			if (skipRealHost) return;
			sh(
				"rm -f /etc/initramfs-tools/hooks/neo-preboot /etc/initramfs-tools/scripts/*/neo-preboot",
			);
			sh(`rm -rf ${WORK} /var/tmp/neo-preboot-lib`);
			if (!before) return;
			const { meta, kernels, rebootWaits } = before;
			if (kernels.includes(meta)) {
				// the hook is gone: an image built now is an ordinary one again
				run(["update-initramfs", "-u", "-k", kver], undefined, 10 * MINUTES);
				return;
			}
			// The target has no kernel of its own, and updates-apt.test.ts counts on that: what beforeAll brought is purged (not
			// removed: dpkg-query still knows a package with config files left). The kernel's hooks delete its initramfs.
			const added = kernelPackages().filter((p) => !kernels.includes(p));
			if (added.length > 0)
				ok([
					"env",
					"DEBIAN_FRONTEND=noninteractive",
					"dpkg",
					"--purge",
					// a package whose unpacking broke off can be purged too
					"--force-remove-reinstreq",
					...added,
				]);
			// the kernel's maintainer scripts may have asked for a restart
			if (!rebootWaits)
				sh("rm -f /run/reboot-required /run/reboot-required.pkgs");
			expect(
				run(["dpkg-query", "-W", meta]).status,
				`dpkg still knows ${meta}`,
			).not.toBe(0);
		}, 15 * MINUTES);

		it(
			"a plain host's image is unchanged by the hook (dormant without /etc/neo/preboot.conf)",
			() => {
				// no NEO_PREBOOT_ROOT: the real root has no preboot.conf
				const plain = `${WORK}/plain.img`;
				sh(`mv /etc/initramfs-tools/hooks/neo-preboot ${WORK}/hook.off`);
				ok(["mkinitramfs", "-o", `${WORK}/without.img`, kver]);
				sh(`mv ${WORK}/hook.off /etc/initramfs-tools/hooks/neo-preboot`);
				ok(["mkinitramfs", "-o", plain, kver]);
				const strip = (l: string[]) =>
					l.filter((f) => !/^root-[A-Za-z0-9]+/.test(f));
				expect(strip(listing(plain)).sort()).toEqual(
					strip(listing(`${WORK}/without.img`)).sort(),
				);
				expect(listing(plain).some((f) => f.startsWith("neo-preboot"))).toBe(
					false,
				);
			},
			10 * MINUTES,
		);

		it(
			"builds the allow-list into a real image and nothing forbidden",
			() => {
				buildInputs();
				const r = run(
					[...ENV, "mkinitramfs", "-o", IMAGE, kver],
					undefined,
					10 * MINUTES,
				);
				expect(r.status, r.err).toBe(0);
				const files = listing(IMAGE);
				for (const f of [
					"neo-preboot/bin/node",
					"neo-preboot/ssh-menu",
					"neo-preboot/package.json",
					"neo-preboot/conf.json",
					"neo-preboot/preboot/main.js",
					"neo-preboot/preboot/page-main.js",
					"neo-preboot/preboot/ssh-menu-main.js",
					"neo-preboot/statelock/recovery.js",
					"neo-preboot/tls/cert.pem",
					"neo-preboot/tls/key.pem",
					"neo-preboot/ts/tailscaled.state",
					"usr/sbin/tailscaled",
					"etc/ssl/certs/ca-certificates.crt",
					"scripts/init-premount/neo-preboot",
					"scripts/local-top/neo-preboot",
					"scripts/init-bottom/neo-preboot",
				])
					expect(files, f).toContain(f);
				expect(
					files.some((f) =>
						/^root-[A-Za-z0-9]+\/\.ssh\/authorized_keys$/.test(f),
					),
				).toBe(true);
				for (const f of files) {
					expect(f).not.toMatch(/^etc\/neo(\/|$)/);
					expect(f).not.toMatch(/recovery-key|neo\.env|^var\/lib\/neo/);
				}
				// no canary in any file of the image
				sh(
					`rm -rf ${WORK}/unpacked && unmkinitramfs ${IMAGE} ${WORK}/unpacked`,
				);
				const hit = run(["grep", "-rl", CANARY, `${WORK}/unpacked`]);
				expect(hit.status, `the canary is in: ${hit.out}`).toBe(1);
				// the forced menu is in the image's authorized_keys, the key file is private
				const keys = sh(
					`cat ${WORK}/unpacked/main/root-*/.ssh/authorized_keys 2>/dev/null || cat ${WORK}/unpacked/root-*/.ssh/authorized_keys`,
				);
				expect(keys).toContain('command="/neo-preboot/ssh-menu"');
				expect(
					sh(
						`stat -c %a ${WORK}/unpacked/main/neo-preboot/tls/key.pem 2>/dev/null || stat -c %a ${WORK}/unpacked/neo-preboot/tls/key.pem`,
					).trim(),
				).toBe("600");
			},
			10 * MINUTES,
		);

		it(
			"`neo-preboot check` passes the image, and fails it when a piece is gone",
			() => {
				const env = [
					...ENV,
					"NEO_CONV_ROOT=" + FAKE,
					"NEO_CONV_NOW=1766300000",
				];
				const good = run([
					...env,
					"bash",
					"/var/tmp/neo-preboot-lib/neo-preboot",
					"check",
					"--image",
					IMAGE,
				]);
				expect(good.status, good.out + good.err).toBe(0);
				expect(good.out).toContain("ok image");
				const bad = `${WORK}/bad.img`;
				ok(["mkinitramfs", "-o", bad, kver]);
				const fail = run([
					...env,
					"bash",
					"/var/tmp/neo-preboot-lib/neo-preboot",
					"check",
					"--image",
					bad,
				]);
				// bad.img was built WITHOUT the fake root: no preboot.conf there, so the hook was dormant and the image lacks every required piece
				expect(fail.status).toBe(1);
				expect(fail.out).toContain("missing: neo-preboot/preboot/main.js");
			},
			10 * MINUTES,
		);

		it(
			"a missing input fails update-initramfs and keeps the previous image",
			() => {
				buildInputs();
				const first = run(
					[...ENV, "update-initramfs", "-u", "-k", kver],
					undefined,
					10 * MINUTES,
				);
				expect(first.status, first.err).toBe(0);
				const image = `/boot/initrd.img-${kver}`;
				const before = sh(`sha256sum ${image}`).split(" ")[0];
				expect(listing(image)).toContain("neo-preboot/preboot/main.js");
				// the TLS key goes missing
				buildInputs({ key: false });
				const r = run(
					[...ENV, "update-initramfs", "-u", "-k", kver],
					undefined,
					10 * MINUTES,
				);
				expect(r.status).not.toBe(0);
				expect(r.err).toContain(
					"neo-preboot: the unlock environment would be incomplete: the TLS key; the previous image is kept",
				);
				expect(sh(`sha256sum ${image}`).split(" ")[0]).toBe(before);
				expect(listing(image)).toContain("neo-preboot/preboot/main.js");
			},
			20 * MINUTES,
		);
	},
);

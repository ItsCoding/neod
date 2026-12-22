import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

const remote = `/var/tmp/neo-virt-test-${process.pid}`;
const SCRIPTS = `${remote}/a/neo/install`;
const VMS_DIR = "/var/lib/libvirt/images/neo-vms";
const ISO_DIR = "/var/lib/libvirt/images/neo-iso";
const templatesFor = (arch: string) =>
	arch === "x86_64"
		? [
				"/usr/share/OVMF/OVMF_VARS_4M.qcow2",
				"/usr/share/OVMF/OVMF_VARS_4M.ms.qcow2",
			]
		: ["/usr/share/AAVMF/AAVMF_VARS.qcow2"];

const virsh = (...args: string[]) =>
	run(["virsh", "-c", "qemu:///system", ...args]);
const poolInfo = (pool: string) => virsh("pool-info", "--pool", pool).out;
const poolXml = (pool: string) => virsh("pool-dumpxml", "--pool", pool).out;

describe.skipIf(skipRealHost)("virtualization stage", () => {
	let work = "";
	let TEMPLATES: string[] = [];

	beforeAll(() => {
		TEMPLATES = templatesFor(ok(["uname", "-m"]).trim());
		work = mkdtempSync(join(tmpdir(), "neo-virt-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		// A host that never had the stage: no pools, no converted templates.
		for (const pool of ["neo-vms", "neo-iso"]) {
			virsh("pool-destroy", "--pool", pool);
			virsh("pool-undefine", "--pool", pool);
		}
		sh(
			"rm -f /usr/share/OVMF/*.qcow2* /usr/share/AAVMF/*.qcow2*; rm -rf /var/lib/libvirt/images/neo-vms /var/lib/libvirt/images/neo-iso /tmp/other",
		);
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
	}, 60 * 60_000);

	afterAll(() => {
		run(["bash", `${SCRIPTS}/uninstall.sh`, "--purge-data", "--yes"]);
		removeNeo();
		for (const pool of ["neo-vms", "neo-iso"]) {
			virsh("pool-destroy", "--pool", pool);
			virsh("pool-undefine", "--pool", pool);
		}
		sh("rm -rf /tmp/other");
		run(["rm", "-rf", remote]);
		rmSync(work, { recursive: true, force: true });
	}, 300_000);

	it("refuses without --allow-tcg on a host without KVM, before anything changes", () => {
		expect(run(["test", "-c", "/dev/kvm"]).status).not.toBe(0);
		const r = run(["bash", `${SCRIPTS}/install.sh`, "--yes"]);
		expect(r.status).not.toBe(0);
		expect(r.err).toContain(
			"KVM is not available on this host (/dev/kvm is missing). Enable Intel VT-x or AMD-V (SVM) in the firmware setup, or pass --allow-tcg on a test host (VMs will be very slow).",
		);
		expect(run(["getent", "passwd", "neo"]).status).not.toBe(0);
		expect(run(["test", "-e", "/opt/neo"]).status).not.toBe(0);
	});

	it(
		"installs with --allow-tcg: pools, groups, templates, verify",
		() => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out + r.err).toContain("WARN  no KVM");

			for (const [pool, dir] of [
				["neo-vms", VMS_DIR],
				["neo-iso", ISO_DIR],
			] as const) {
				const info = poolInfo(pool);
				expect(info, pool).toMatch(/State:\s+running/);
				expect(info, pool).toMatch(/Autostart:\s+yes/);
				expect(poolXml(pool)).toContain(`<path>${dir}</path>`);
			}
			const groups = ok(["id", "-nG", "neo"]).trim().split(" ");
			expect(groups).toEqual(
				expect.arrayContaining(["libvirt", "libvirt-qemu"]),
			);
			expect(groups).not.toContain("kvm");
			for (const template of TEMPLATES) {
				expect(ok(["qemu-img", "info", "--output=json", template])).toMatch(
					/"format": *"qcow2"/,
				);
				expect(sh(`stat -c '%a %U' ${template}`).trim()).toBe("644 root");
				expect(sh(`cat ${template}.source-sha256`).trim()).toMatch(
					/^[0-9a-f]{64}$/,
				);
			}
			expect(sh("grep '^NEO_VM_ACCEL=' /etc/neo/neo.env").trim()).toBe(
				"NEO_VM_ACCEL=tcg",
			);

			const verify = run(["bash", `${SCRIPTS}/verify.sh`]);
			expect(verify.status, verify.out).toBe(0);
			expect(verify.out).toMatch(
				/^WARN {2}no KVM: VMs run under TCG \(test host only\)$/m,
			);
			expect(verify.out).toContain(
				"neo is in libvirt (root-equivalent, see spec 4.1)",
			);
			// I-A: the watchdog rule is written; in a container AppArmor is the kernel's of the machine it runs on, so it is not
			// enforced here, and both the installer and verify.sh say so without failing
			expect(
				sh(
					"grep -cxF '  deny /dev/watchdog* rw,' /etc/apparmor.d/local/usr.sbin.libvirtd",
				).trim(),
			).toBe("1");
			expect(r.out + r.err).toMatch(
				/in a container libvirtd's AppArmor is the host kernel's: the watchdog rule is not enforced here \((apparmor-off|not-enforced|not-confined)\)/,
			);
			expect(verify.out).toMatch(
				/^WARN {2}libvirtd may open a host watchdog that a disk image's header names: /m,
			);
		},
		30 * 60_000,
	);

	it("neo reaches libvirt under a sandbox like neo.service", () => {
		const r = run([
			"systemd-run",
			"--wait",
			"--pipe",
			"--uid=neo",
			"--gid=neo",
			"-p",
			"NoNewPrivileges=yes",
			"-p",
			"ProtectSystem=strict",
			"-p",
			"ProtectHome=yes",
			"-p",
			"PrivateDevices=yes",
			"-p",
			"PrivateTmp=yes",
			"virsh",
			"-c",
			"qemu:///system",
			"list",
			"--all",
		]);
		expect(r.status, r.err + r.out).toBe(0);
	});

	it("neo runs virsh as itself", () => {
		const r = run(
			["virsh", "-c", "qemu:///system", "pool-info", "--pool", "neo-vms"],
			"neo",
		);
		expect(r.status, r.err).toBe(0);
	});

	it(
		"a second run changes nothing",
		() => {
			const xml = poolXml("neo-vms") + poolXml("neo-iso");
			const mtimes = sh(`stat -c %Y ${TEMPLATES.join(" ")}`);
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out + r.err).toContain("virtualization: no change");
			expect(poolXml("neo-vms") + poolXml("neo-iso")).toBe(xml);
			expect(sh(`stat -c %Y ${TEMPLATES.join(" ")}`)).toBe(mtimes);
		},
		30 * 60_000,
	);

	it(
		"a changed stock template is converted again",
		() => {
			const [template] = TEMPLATES;
			sh(`echo 0 > ${template}.source-sha256`);
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			expect(r.out).toContain(`converted`);
			expect(sh(`cat ${template}.source-sha256`).trim()).toMatch(
				/^[0-9a-f]{64}$/,
			);
			expect(sh(`cat ${template}.source-sha256`).trim()).not.toBe("0");
		},
		30 * 60_000,
	);

	it(
		"a foreign pool target is refused and left untouched",
		() => {
			sh("mkdir -p /tmp/other");
			virsh("pool-destroy", "--pool", "neo-iso");
			virsh("pool-undefine", "--pool", "neo-iso");
			ok([
				"virsh",
				"-c",
				"qemu:///system",
				"pool-define-as",
				"--name",
				"neo-iso",
				"--type",
				"dir",
				"--target",
				"/tmp/other",
			]);
			try {
				const r = install(`${remote}/a`);
				expect(r.status).not.toBe(0);
				expect(r.err).toContain(
					`pool neo-iso exists with target /tmp/other, expected ${ISO_DIR}; neod never redefines it`,
				);
				expect(poolXml("neo-iso")).toContain("<path>/tmp/other</path>");
			} finally {
				virsh("pool-destroy", "--pool", "neo-iso");
				virsh("pool-undefine", "--pool", "neo-iso");
			}
			const again = install(`${remote}/a`);
			expect(again.status, again.err + again.out).toBe(0);
			expect(poolInfo("neo-iso")).toMatch(/State:\s+running/);
			expect(poolXml("neo-iso")).toContain(`<path>${ISO_DIR}</path>`);
		},
		30 * 60_000,
	);

	it("uninstall keeps libvirt and the pools and says how to remove them", () => {
		const r = run(["bash", "/opt/neo/uninstall.sh"]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("pool-destroy");
		expect(r.out).toContain("pool-undefine");
		expect(run(["systemctl", "is-active", "libvirtd.service"]).out.trim()).toBe(
			"active",
		);
		expect(poolInfo("neo-vms")).toMatch(/State:\s+running/);
		expect(poolInfo("neo-iso")).toMatch(/State:\s+running/);
	}, 120_000);
});

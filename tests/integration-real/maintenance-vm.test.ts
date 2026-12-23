import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AptStatusView, Machine } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../apps/server/src/db/migrate.js";
import { openDb } from "../../apps/server/src/db/open.js";
import { audit, job } from "../../apps/server/src/db/schema.js";
import { JobService } from "../../apps/server/src/jobs/service.js";
import { createMaintenance } from "../../apps/server/src/maintenance/wiring.js";
import { createHost } from "../../packages/host/src/index.js";
import { createRealTerminal } from "../../packages/host/src/real/terminal.js";
import { ok, run, sh, skipRealHost, sshPort } from "./helpers.js";

// Maintenance of a VM against a real Debian 13 with systemd, sshd and sudo: the dev target container plays the VM. neo reaches
// it the way it reaches a VM (the real terminal driver, over ssh with a key and a pinned host key) and runs the real collection
// script and the real upgrade unit. The container is offline, so a local flat apt repository holds one package whose newer
// version is the only update: `apt-get update` (the first step of the upgrade) then needs no network. The container's Debian
// source file is moved aside for the run and put back at the end.

const SSH_KEY = fileURLToPath(
	new URL("../../install/dev-target/.state/id_ed25519", import.meta.url),
);
const REPO = "/srv/neo-t-repo";
const PKG = "neo-t-maint";
const PW_USER = "neotvm";
const JOURNAL_USER = "neotjr";
const PASSWORD = `pw-${randomBytes(8).toString("hex")}`;

const NOPASSWD_VM = {
	id: randomUUID(),
	name: "dev-vm",
	user: "user",
};
const PASSWORD_VM = {
	id: randomUUID(),
	name: "pw-vm",
	user: PW_USER,
};
const JOURNAL_VM = {
	id: randomUUID(),
	name: "jr-vm",
	user: JOURNAL_USER,
};
const VMS = [NOPASSWD_VM, PASSWORD_VM, JOURNAL_VM];

const machine = (vm: (typeof VMS)[number]): Machine =>
	({
		id: vm.id,
		name: vm.name,
		state: "running",
		ip: "127.0.0.1",
		os: { family: "linux", label: "Debian 13" },
	}) as Machine;

/** The package at version 1.0 is installed and 1.1 is what the repository offers. */
function resetPackage() {
	sh(`dpkg -i --force-downgrade ${REPO}/${PKG}_1.0_all.deb >/dev/null`);
	sh(
		"rm -f /run/neo-apt-upgrade.log; systemctl reset-failed neo-apt-upgrade.service 2>/dev/null || true",
	);
}
// biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query format, not a template
const installed = () => ok(["dpkg-query", "-W", "-f=${Version}", PKG]).trim();

describe.skipIf(skipRealHost)("Maintenance against a real Debian VM", () => {
	let dir: string;
	let db: ReturnType<typeof openDb>;
	let jobs: JobService;
	let maintenance: ReturnType<typeof createMaintenance>;
	const errors: string[] = [];

	beforeAll(async () => {
		// the local repository, the only apt source of the run
		sh(
			[
				"set -e",
				`rm -rf ${REPO} /tmp/neo-t-pkg; mkdir -p ${REPO} /tmp/neo-t-pkg`,
				"for v in 1.0 1.1; do",
				`  p=/tmp/neo-t-pkg/${PKG}_$v; mkdir -p $p/DEBIAN $p/usr/share/${PKG}`,
				`  printf 'Package: ${PKG}\\nVersion: %s\\nArchitecture: all\\nMaintainer: t <t@example.invalid>\\nDescription: neo test package\\n' $v > $p/DEBIAN/control`,
				`  echo $v > $p/usr/share/${PKG}/version`,
				`  dpkg-deb --build $p ${REPO}/${PKG}_\${v}_all.deb >/dev/null`,
				"done",
				`cd ${REPO}`,
				`f=${PKG}_1.1_all.deb`,
				`printf 'Package: ${PKG}\\nVersion: 1.1\\nArchitecture: all\\nMaintainer: t <t@example.invalid>\\nFilename: ./%s\\nSize: %s\\nSHA256: %s\\nDescription: neo test package\\n' $f $(stat -c %s $f) $(sha256sum $f | cut -d' ' -f1) > Packages`,
				"[ -e /etc/apt/sources.list.d/debian.sources ] && mv /etc/apt/sources.list.d/debian.sources /root/neo-t-debian.sources.bak || true",
				`echo 'deb [trusted=yes] file:${REPO} ./' > /etc/apt/sources.list.d/neo-t.list`,
				"apt-get update >/dev/null",
				// a test of the same shard may have installed the release: its own neo-apt-upgrade.service (stage 69) has the
				// name of the VM's transient unit, and systemd-run refuses a name that has a unit file
				"[ -e /etc/systemd/system/neo-apt-upgrade.service ] && mv /etc/systemd/system/neo-apt-upgrade.service /root/neo-t-apt-unit.bak && systemctl daemon-reload || true",
			].join("\n"),
		);
		resetPackage();
		// a second login with a sudo that asks for a password (the sudoers fixture), reached with the same key
		sh(
			[
				"set -e",
				`id ${PW_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ${PW_USER}`,
				`echo '${PW_USER}:${PASSWORD}' | chpasswd`,
				`printf '%s\\n' '${PW_USER} ALL=(ALL) ALL' > /etc/sudoers.d/${PW_USER}`,
				`chmod 0440 /etc/sudoers.d/${PW_USER}`,
				`install -d -m 0700 -o ${PW_USER} -g ${PW_USER} /home/${PW_USER}/.ssh`,
				`install -m 0600 -o ${PW_USER} -g ${PW_USER} /home/user/.ssh/authorized_keys /home/${PW_USER}/.ssh/authorized_keys`,
				`id ${JOURNAL_USER} >/dev/null 2>&1 || useradd --create-home --shell /bin/bash --groups systemd-journal ${JOURNAL_USER}`,
				`printf '%s\\n' '${JOURNAL_USER} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${JOURNAL_USER}`,
				`chmod 0440 /etc/sudoers.d/${JOURNAL_USER}`,
				`install -d -m 0700 -o ${JOURNAL_USER} -g ${JOURNAL_USER} /home/${JOURNAL_USER}/.ssh`,
				`install -m 0600 -o ${JOURNAL_USER} -g ${JOURNAL_USER} /home/user/.ssh/authorized_keys /home/${JOURNAL_USER}/.ssh/authorized_keys`,
			].join("\n"),
		);

		dir = await mkdtemp(join(tmpdir(), "neo-maint-real-"));
		const knownHosts = join(dir, "known_hosts");
		await writeFile(knownHosts, "");
		db = openDb(":memory:");
		runMigrations(db);
		jobs = new JobService({
			db,
			root: join(dir, "jobs"),
			clock: () => Date.now(),
			mode: "in-process",
			host: createHost({ NEO_HOST: "mock" }),
		});
		const terminal = createRealTerminal({
			loginUser: "user",
			identity: {
				open: async () => ({
					keyFile: SSH_KEY,
					knownHostsFile: knownHosts,
					// the key belongs to the dev target's state folder
					dispose: async () => {},
				}),
			},
			resolver: {
				resolve: async (target) => {
					const vm = VMS.find((v) => v.name === target);
					if (!vm) throw new Error(`unknown target ${target}`);
					return {
						host: "127.0.0.1",
						port: Number(sshPort),
						user: vm.user,
						hostKeyAlias: `neo-vm-${vm.id}`,
					};
				},
				targets: async () => [],
			},
		});
		maintenance = createMaintenance({
			db,
			clock: () => Date.now(),
			jobs,
			terminal,
			machines: {
				list: () => VMS.map(machine),
				get: async () => ({ nics: [] }) as never,
			},
			isEnrolled: () => true,
			apt: {
				status: async () => ({ available: false }) as unknown as AptStatusView,
				check: async () => ({}) as never,
			},
			hostname: () => "neo-host",
			onError: (what, error) => errors.push(`${what}: ${String(error)}`),
			upgrade: { pollMs: 500 },
		});
	});

	afterAll(async () => {
		await jobs?.stop();
		await rm(dir, { recursive: true, force: true });
		db?.$client.close();
		// put the container back as it was
		sh(
			[
				`dpkg -P ${PKG} >/dev/null 2>&1 || true`,
				`rm -rf ${REPO} /tmp/neo-t-pkg /etc/apt/sources.list.d/neo-t.list /var/lib/apt/lists/*neo-t-repo* /run/neo-apt-upgrade.log`,
				"[ -e /root/neo-t-debian.sources.bak ] && mv /root/neo-t-debian.sources.bak /etc/apt/sources.list.d/debian.sources || true",
				`userdel -r ${PW_USER} >/dev/null 2>&1 || true`,
				`userdel -r ${JOURNAL_USER} >/dev/null 2>&1 || true`,
				`rm -f /etc/sudoers.d/${PW_USER} /etc/sudoers.d/${JOURNAL_USER}`,
				"systemctl reset-failed neo-apt-upgrade.service 2>/dev/null || true",
				"[ -e /root/neo-t-apt-unit.bak ] && mv /root/neo-t-apt-unit.bak /etc/systemd/system/neo-apt-upgrade.service && systemctl daemon-reload || true",
			].join("\n"),
		);
	});

	it("collects the waiting update with the real apt-get -s output", async () => {
		const view = await maintenance.vmCollector.collect(NOPASSWD_VM.id);
		expect(errors).toEqual([]);
		expect(view).toMatchObject({
			coverage: "ok",
			reason: null,
			rebootRequired: false,
		});
		expect(view.updates).toEqual([
			expect.objectContaining({
				name: PKG,
				from: "1.0",
				to: "1.1",
				security: false,
			}),
		]);
		// `apt-get update` just ran: the lists are fresh
		expect(view.listsAgeMs).not.toBeNull();
		expect(view.listsAgeMs ?? Number.POSITIVE_INFINITY).toBeLessThan(600_000);
		// the same through the overview, with the exposure of a machine that is not published
		const rows = await maintenance.overview.rows();
		expect(rows.find((r) => r.ref === NOPASSWD_VM.id)).toMatchObject({
			kind: "vm",
			state: "updates",
			summary: expect.stringContaining("1 update"),
		});
	});

	it("collects nothing from a VM it cannot log in to, and says why", async () => {
		const ghost = { id: randomUUID(), name: "ghost-vm", user: "nobody-here" };
		VMS.push(ghost);
		try {
			const view = await maintenance.vmCollector.collect(ghost.id);
			expect(view.coverage).toBe("failed");
			expect(view.reason).toBeTruthy();
			expect(view.updates).toEqual([]);
		} finally {
			VMS.splice(VMS.indexOf(ghost), 1);
		}
	});

	it("installs the update in a VM whose sudo needs no password", async () => {
		resetPackage();
		await maintenance.vmCollector.collect(NOPASSWD_VM.id);
		const started = await jobs.start("maintenance.vm.upgrade", {
			machineId: NOPASSWD_VM.id,
		});
		await jobs.ended(started.id);
		const view = jobs.get(started.id);
		const log = jobs.logLines(started.id, 0, 100_000, true).lines.join("\n");
		expect(view?.state, `${view?.message}\n${log}`).toBe("succeeded");
		expect(installed()).toBe("1.1");
		// the unit's output was followed; its result line is read, not shown
		expect(log).toContain(`Setting up ${PKG}`);
		expect(log).not.toContain("neo-apt-exit");
		// the collection after the run sees nothing waiting
		const after = maintenance.vmCollector.view(machine(NOPASSWD_VM));
		expect(after.coverage).toBe("ok");
		expect(after.updates).toEqual([]);
		const audits = db
			.select()
			.from(audit)
			.all()
			.filter((a) => a.action.startsWith("maintenance."));
		expect(audits.some((a) => a.action === "maintenance.vm.upgrade.sudo")).toBe(
			true,
		);
	}, 120_000);

	it("an account that reads the journal gets the log from the journal, not from a file", async () => {
		resetPackage();
		await maintenance.vmCollector.collect(JOURNAL_VM.id);
		const started = await jobs.start("maintenance.vm.upgrade", {
			machineId: JOURNAL_VM.id,
		});
		await jobs.ended(started.id);
		const view = jobs.get(started.id);
		const log = jobs.logLines(started.id, 0, 100_000, true).lines.join("\n");
		expect(view?.state, `${view?.message}\n${log}`).toBe("succeeded");
		expect(installed()).toBe("1.1");
		expect(log).toContain("following the journal of the unit");
		expect(log).toContain(`Setting up ${PKG}`);
		// no log file was written for it
		expect(run(["ls", "/run/neo-apt-upgrade.log"]).status).not.toBe(0);
	}, 120_000);

	it("installs with a password given once: only ssh's stdin ever carries it", async () => {
		resetPackage();
		await maintenance.vmCollector.collect(PASSWORD_VM.id);
		expect(installed()).toBe("1.0");
		const started = await jobs.start("maintenance.vm.upgrade", {
			machineId: PASSWORD_VM.id,
		});
		maintenance.sudo.put(started.id, PASSWORD);
		await jobs.ended(started.id);
		const view = jobs.get(started.id);
		const log = jobs.logLines(started.id, 0, 100_000, true).lines.join("\n");
		expect(view?.state, `${view?.message}\n${log}`).toBe("succeeded");
		expect(installed()).toBe("1.1");
		// neotvm is in no group that reads the journal: the log came from the unit's own file, line by line
		expect(run(["id", "-nG", PW_USER]).out).not.toMatch(/systemd-journal|adm/);
		expect(log).toContain("cannot read the journal");
		expect(log).toContain(`Setting up ${PKG}`);
		// the password is in no row, no audit entry, no log and no message
		const everything = JSON.stringify([
			db.select().from(job).all(),
			db.select().from(audit).all(),
			view,
			log,
			errors,
		]);
		expect(everything).not.toContain(PASSWORD);
		const unitLog = run(["cat", "/run/neo-apt-upgrade.log"]);
		expect(unitLog.out + unitLog.err).not.toContain(PASSWORD);
		// and the entry in memory is gone with the job
		expect(maintenance.sudo.take(started.id)).toBeNull();
	}, 120_000);

	it("a wrong password fails the run before anything is installed, and the message does not hold it", async () => {
		resetPackage();
		const wrong = `wrong-${randomBytes(6).toString("hex")}`;
		const started = await jobs.start("maintenance.vm.upgrade", {
			machineId: PASSWORD_VM.id,
		});
		maintenance.sudo.put(started.id, wrong);
		await jobs.ended(started.id);
		const view = jobs.get(started.id);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/^sudo refused the password/);
		expect(installed()).toBe("1.0");
		const log = jobs.logLines(started.id, 0, 100_000, true).lines.join("\n");
		expect(
			JSON.stringify([view, log, db.select().from(audit).all()]),
		).not.toContain(wrong);
	}, 120_000);

	it("a VM whose sudo needs a password and was given none says so", async () => {
		resetPackage();
		const started = await jobs.start("maintenance.vm.upgrade", {
			machineId: PASSWORD_VM.id,
		});
		await jobs.ended(started.id);
		const view = jobs.get(started.id);
		expect(view?.state).toBe("failed");
		expect(view?.message).toMatch(/^sudo needs a password/);
		expect(installed()).toBe("1.0");
	}, 120_000);
});

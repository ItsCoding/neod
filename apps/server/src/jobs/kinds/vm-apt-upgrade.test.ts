import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockTerminal } from "@neo/host";
import type { JobStep, JobView, Machine } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { writeAudit } from "../../auth/audit.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit as auditTable, job } from "../../db/schema.js";
import { createSudoPasswords } from "../../maintenance/sudo.js";
import { JobService } from "../service.js";
import {
	createVmAptUpgradeJob,
	type VmAptUpgradeDeps,
	vmUpgradeStarted,
} from "./vm-apt-upgrade.js";

// The VM upgrade against stand-ins for `sudo`, `systemctl`, `journalctl` and `tail` on a PATH of this test. The mock host runs
// a "remote" command on this machine, so what ssh would carry as the remote command line is the argv of the stand-in.

const MACHINE_ID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";
const PASSWORD = "hunter2-Xq9!zz";

let tmp: string;
let state: string;
let jobsRoot: string;

const STUBS: Record<string, string> = {
	sudo: `#!/bin/sh
S="$STUB_STATE"
echo "sudo $*" >> "$S/calls.log"
env > "$S/env.sudo.$$"
case "$1" in
-n)
  if [ "$2" = "-l" ]; then
    if [ -f "$S/sudoers-missing" ]; then exit 1; fi
    if [ -f "$S/file-line-missing" ]; then case "$*" in *StandardOutput=truncate*) exit 1;; esac; fi
    exit 0
  fi
  if [ "$2" = "systemd-run" ]; then
    if [ -f "$S/sudoers-missing" ] || [ -f "$S/start-refused" ]; then echo "sudo: a password is required" >&2; exit 1; fi
    echo "$*" > "$S/started-with"
    touch "$S/unit-active"
    exit 0
  fi
  if [ -f "$S/nopasswd" ]; then exit 0; fi
  echo "sudo: a password is required" >&2
  exit 1 ;;
-S)
  cat > "$S/stdin.$$"
  if [ ! -f "$S/nopasswd" ]; then
    if [ "$(head -n 1 "$S/stdin.$$")" != "$(cat "$S/password")" ]; then
      echo "Sorry, try again." >&2
      echo "sudo: 1 incorrect password attempt" >&2
      exit 1
    fi
  fi
  if [ -f "$S/start-fails" ]; then echo "sudo: systemd-run: command not found" >&2; exit 1; fi
  echo "$*" > "$S/started-with"
  touch "$S/unit-active"
  exit 0 ;;
esac
exit 2
`,
	systemctl: `#!/bin/sh
S="$STUB_STATE"
echo "systemctl $*" >> "$S/calls.log"
case "$1" in
is-active)
  if [ -f "$S/already-active" ]; then echo active; exit 0; fi
  echo inactive; exit 3 ;;
show)
  n=$(cat "$S/show-count" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$S/show-count"
  if [ -f "$S/unit-active" ] && [ "$n" -le "$(cat "$S/show-active-polls" 2>/dev/null || echo 1)" ]; then
    echo ActiveState=active; echo Result=success; echo ExecMainStatus=0
  elif [ -f "$S/unit-failed-state" ]; then
    echo ActiveState=failed; echo Result=exit-code; echo ExecMainStatus=100
  else
    echo ActiveState=inactive; echo Result=success; echo ExecMainStatus=0
  fi ;;
esac
exit 0
`,
	journalctl: `#!/bin/sh
S="$STUB_STATE"
echo "journalctl $*" >> "$S/calls.log"
case " $* " in
*" -n0 "*)
  if [ -f "$S/journal-denied" ]; then echo "Hint: You are currently not seeing messages from other users and the system." >&2; fi
  echo "-- cursor: s=ab12;i=1;b=cd34;m=1;t=1;x=1"
  exit 0 ;;
*" -fu "*)
  cat "$S/unit-lines"
  while :; do sleep 0.05; done ;;
esac
exit 0
`,
	id: `#!/bin/sh
S="$STUB_STATE"
echo "id $*" >> "$S/calls.log"
if [ -f "$S/journal-denied" ] || [ -f "$S/no-journal-group" ]; then echo "user sudo"; else echo "user adm sudo"; fi
`,
	tail: `#!/bin/sh
S="$STUB_STATE"
echo "tail $*" >> "$S/calls.log"
cat "$S/unit-lines"
while :; do sleep 0.05; done
`,
};

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "neo-vmupg-"));
	state = join(tmp, "state");
	jobsRoot = join(tmp, "jobs");
	const bin = join(tmp, "bin");
	for (const dir of [state, jobsRoot, bin]) mkdirSync(dir, { recursive: true });
	for (const [name, text] of Object.entries(STUBS)) {
		writeFileSync(join(bin, name), text);
		chmodSync(join(bin, name), 0o755);
	}
	writeFileSync(join(state, "password"), `${PASSWORD}\n`);
	writeFileSync(
		join(state, "unit-lines"),
		"Reading package lists...\nSetting up libssl3t64 (3.5.1-1+deb13u1) ...\nneo-apt-exit 0\n",
	);
	writeFileSync(join(state, "calls.log"), "");
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
	vi.restoreAllMocks();
});

const flag = (name: string, text = "") =>
	writeFileSync(join(state, name), text);
const read = (name: string) => readFileSync(join(state, name), "utf8");
const files = (prefix: string) =>
	readdirSync(state).filter((f) => f.startsWith(prefix));

const machine = {
	id: MACHINE_ID,
	name: "dev-vm",
	state: "running",
	ip: "192.168.1.50",
	os: { family: "linux", label: "Debian" },
} as unknown as Machine;

interface Run {
	view: JobView;
	log: string;
	collected: string[];
	audits: Array<{ action: string; detail: Record<string, unknown> }>;
	db: ReturnType<typeof openDb>;
	sudo: ReturnType<typeof createSudoPasswords>;
	paramsJson: string;
}

async function runUpgrade(
	options: {
		password?: string;
		deps?: Partial<VmAptUpgradeDeps>;
		mode?: "in-process" | "runner";
		params?: Record<string, unknown>;
	} = {},
): Promise<Run> {
	const db = openDb(":memory:");
	runMigrations(db);
	const sudo = createSudoPasswords();
	const collected: string[] = [];
	const audits: Run["audits"] = [];
	const env = {
		...process.env,
		PATH: `${join(tmp, "bin")}:${process.env.PATH}`,
		STUB_STATE: state,
	};
	const deps: VmAptUpgradeDeps = {
		terminal: createMockTerminal(() => 0, {
			env,
		}) as VmAptUpgradeDeps["terminal"],
		machines: () => [machine],
		coverage: () => ({ covered: true, reason: null }),
		sudo,
		collect: async (id) => {
			collected.push(id);
		},
		audit: (action, target, detail) => {
			audits.push({ action, detail });
			writeAudit(db, 1, { action, target, detail });
		},
		pollMs: 10,
		drainMs: 1000,
		...options.deps,
	};
	const service = new JobService({
		db,
		root: jobsRoot,
		clock: () => 1,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	service.register(createVmAptUpgradeJob(() => deps) as never);
	const started = await service.start("maintenance.vm.upgrade", {
		machineId: MACHINE_ID,
		...options.params,
	});
	// What the router does right after the job has started.
	if (options.password) sudo.put(started.id, options.password);
	await service.ended(started.id);
	const view = service.get(started.id) as JobView;
	const log = service.logLines(started.id, 0, 10_000, true).lines.join("\n");
	const paramsJson = readFileSync(
		join(jobsRoot, started.id, "params.json"),
		"utf8",
	);
	return { view, log, collected, audits, db, sudo, paramsJson };
}

/** Everything the password must not be in: argv of the stand-ins, their environments, the job's log, params, rows, errors. */
function expectNoPasswordAnywhere(run: Run) {
	const corpus = [
		read("calls.log"),
		...files("env.sudo.").map((f) => read(f)),
		run.log,
		run.paramsJson,
		JSON.stringify(run.view),
		JSON.stringify(run.db.select().from(job).all()),
		JSON.stringify(run.db.select().from(auditTable).all()),
		JSON.stringify(run.audits),
		...readdirSync(join(jobsRoot, run.view.id)).map((f) =>
			readFileSync(join(jobsRoot, run.view.id, f), "utf8"),
		),
	].join("\n");
	expect(corpus).not.toContain(PASSWORD);
	expect(corpus).not.toContain("hunter2");
}

describe("with sudo that needs no password", () => {
	beforeEach(() => flag("nopasswd"));

	test("succeeds, writes nothing to sudo's stdin, and collects afterwards", async () => {
		const run = await runUpgrade();
		expect(run.view.state).toBe("succeeded");
		expect(run.view.result).toEqual({ ok: true, sudo: "nopasswd" });
		const stdins = files("stdin.");
		expect(stdins).toHaveLength(1);
		expect(read(stdins[0] as string)).toBe("");
		expect(run.collected).toEqual([MACHINE_ID]);
		expect(run.log).toContain("Setting up libssl3t64");
		expect(run.log).not.toContain("neo-apt-exit");
		expect(run.audits).toEqual([
			{ action: "maintenance.vm.upgrade.sudo", detail: { sudo: "nopasswd" } },
		]);
		expect(run.view.steps.map((s) => s.state)).toEqual([
			"done",
			"done",
			"done",
			"done",
		]);
	});

	test("starts the unit with the constant script and follows the journal from the cursor", async () => {
		await runUpgrade();
		const started = read("started-with");
		expect(started).toContain(
			"-S -p  sh -c systemd-run --unit=neo-apt-upgrade --collect --quiet",
		);
		expect(started).toContain("apt-get -y -q --no-remove");
		expect(started).not.toContain("dist-upgrade");
		const calls = read("calls.log");
		expect(calls).toContain("systemctl is-active neo-apt-upgrade");
		expect(calls).toContain("sudo -n true");
		expect(calls).toContain(
			"journalctl -fu neo-apt-upgrade -o cat --no-pager --after-cursor=s=ab12;i=1;b=cd34;m=1;t=1;x=1",
		);
		expect(calls).toContain(
			"systemctl show neo-apt-upgrade -p ActiveState,Result,ExecMainStatus",
		);
	});

	test("a password given although none is needed is dropped, not used", async () => {
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("succeeded");
		expect(read(files("stdin.")[0] as string)).toBe("");
		expect(run.sudo.size()).toBe(0);
		expectNoPasswordAnywhere(run);
	});

	test("refuses when an upgrade is already running in the VM, before it asks sudo for anything", async () => {
		flag("already-active");
		const run = await runUpgrade();
		expect(run.view).toMatchObject({
			state: "failed",
			message: "an upgrade is already running in dev-vm",
		});
		expect(read("calls.log")).not.toContain("sudo");
		expect(run.collected).toEqual([]);
		expect(run.audits.map((a) => a.action)).toEqual([
			"maintenance.vm.upgrade.failed",
		]);
	});

	test("a failed apt-get (the unit's last line) fails the run with its code", async () => {
		flag(
			"unit-lines",
			"Err:1 http://deb.debian.org trixie InRelease\nneo-apt-exit 100\n",
		);
		const run = await runUpgrade();
		expect(run.view).toMatchObject({
			state: "failed",
			message: "apt-get ended with code 100 in dev-vm",
		});
		expect(run.collected).toEqual([]);
		expect(run.audits.at(-1)?.action).toBe("maintenance.vm.upgrade.failed");
	});

	test("without the last line the failed state of the unit still gives the code", async () => {
		flag("unit-lines", "Reading package lists...\n");
		flag("unit-failed-state");
		flag("show-active-polls", "0");
		// The stand-in starts the unit when sudo -S runs; show says failed from the first poll on.
		const run = await runUpgrade({ deps: { drainMs: 100 } });
		expect(run.view.state).toBe("failed");
		expect(run.view.message).toBe("apt-get ended with code 100 in dev-vm");
	});

	test("without the last line and no failed state the result is unknown, never success", async () => {
		flag("unit-lines", "Reading package lists...\n");
		const run = await runUpgrade({ deps: { drainMs: 100 } });
		expect(run.view.state).toBe("failed");
		expect(run.view.message).toMatch(/result could not be read/);
	});

	test("a collection that fails afterwards does not fail the run", async () => {
		const run = await runUpgrade({
			deps: {
				collect: async () => {
					throw new Error("ssh timeout");
				},
			},
		});
		expect(run.view.state).toBe("succeeded");
		expect(run.log).toContain("could not collect");
	});

	test("a machine that is not covered is refused before any connection", async () => {
		const run = await runUpgrade({
			deps: { coverage: () => ({ covered: false, reason: "stopped" }) },
		});
		expect(run.view).toMatchObject({
			state: "failed",
			message: "dev-vm is not covered: stopped",
		});
		expect(read("calls.log")).toBe("");
	});

	test("the log is the unit's output when the account cannot read the journal: the script variant with a file and tail -F", async () => {
		flag("journal-denied");
		const run = await runUpgrade();
		expect(run.view.state).toBe("succeeded");
		expect(read("started-with")).toContain(
			"StandardOutput=append:/run/neo-apt-upgrade.log",
		);
		const calls = read("calls.log");
		expect(calls).toContain("tail -n +1 -F /run/neo-apt-upgrade.log");
		expect(calls).not.toContain("journalctl -fu");
		expect(run.log).toContain("cannot read the journal");
		expect(run.log).toContain("Setting up libssl3t64");
	});

	test("an account in no journal group follows the log file even when journalctl says nothing against it", async () => {
		// Seen on Debian 13: for such an account `journalctl -u <unit>` prints neither entries nor a hint, like a unit that never ran.
		flag("no-journal-group");
		const run = await runUpgrade();
		expect(run.view.state).toBe("succeeded");
		const calls = read("calls.log");
		expect(calls).toContain("id -nG");
		expect(calls).toContain("tail -n +1 -F /run/neo-apt-upgrade.log");
		expect(calls).not.toContain("journalctl -fu");
		expect(run.log).toContain("cannot read the journal");
	});

	test("an account in the adm group follows the journal", async () => {
		const run = await runUpgrade();
		expect(run.view.state).toBe("succeeded");
		const calls = read("calls.log");
		expect(calls).toContain("journalctl -fu");
		expect(calls).not.toContain("tail -n +1 -F");
		expect(run.log).toContain("following the journal of the unit");
	});

	test("stopping the job stops following but leaves the unit alone", async () => {
		flag("show-active-polls", "100000");
		flag("unit-lines", "Reading package lists...\n");
		const db = openDb(":memory:");
		runMigrations(db);
		const env = {
			...process.env,
			PATH: `${join(tmp, "bin")}:${process.env.PATH}`,
			STUB_STATE: state,
		};
		const service = new JobService({
			db,
			root: jobsRoot,
			clock: () => 1,
			mode: "in-process",
			host: createHost({ NEO_HOST: "mock" }),
		});
		service.register(
			createVmAptUpgradeJob(() => ({
				terminal: createMockTerminal(() => 0, {
					env,
				}) as VmAptUpgradeDeps["terminal"],
				machines: () => [machine],
				coverage: () => ({ covered: true, reason: null }),
				sudo: createSudoPasswords(),
				collect: async () => {},
				audit: () => {},
				pollMs: 10,
			})) as never,
		);
		const started = await service.start("maintenance.vm.upgrade", {
			machineId: MACHINE_ID,
		});
		await vi.waitFor(() =>
			expect(
				service.logLines(started.id, 0, 100, true).lines.join("\n"),
			).toContain("Reading package lists"),
		);
		await service.cancel(started.id);
		await service.ended(started.id);
		expect(service.get(started.id)?.state).toBe("cancelled");
		expect(read("calls.log")).not.toMatch(/systemctl (stop|kill)/);
	});
});

describe("noPassword (auto-update): sudo -n with the exact argv, never a password", () => {
	test("probes with sudo -n -l of the upgrade, starts it with sudo -n and the journal argv, and takes no password", async () => {
		const run = await runUpgrade({
			password: PASSWORD,
			params: { noPassword: true },
		});
		expect(run.view.state).toBe("succeeded");
		expect(run.view.result).toEqual({ ok: true, sudo: "nopasswd" });
		const calls = read("calls.log");
		expect(calls).toContain(
			"sudo -n -l systemd-run --unit=neo-apt-upgrade --collect --quiet -- sh -c apt-get update && ",
		);
		expect(calls).not.toContain("sudo -n true");
		expect(calls).not.toContain("sudo -S");
		expect(read("started-with")).toContain(
			"-n systemd-run --unit=neo-apt-upgrade --collect --quiet -- sh -c apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y -q --no-remove",
		);
		expect(read("started-with")).not.toContain("-S");
		// a password that was put anyway is never read: it stays for the router's cleanup (or the job's finally)
		expect(files("stdin.")).toEqual([]);
		expect(calls).toContain("journalctl -fu neo-apt-upgrade");
		expect(run.collected).toEqual([MACHINE_ID]);
		expectNoPasswordAnywhere(run);
	});

	test("with an unreadable journal it starts the file variant, still with sudo -n", async () => {
		flag("journal-denied");
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view.state).toBe("succeeded");
		const started = read("started-with");
		expect(started).toContain(
			"-n systemd-run --unit=neo-apt-upgrade --collect --quiet -p StandardOutput=truncate:/run/neo-apt-upgrade.log -p StandardError=inherit -- sh -c apt-get update && ",
		);
		expect(started).not.toContain(": >");
		expect(read("calls.log")).toContain(
			"tail -n +1 -F /run/neo-apt-upgrade.log",
		);
	});

	test("a sudo -l refusal fails with FORBIDDEN 'passwordless sudo is not set up for the upgrade' and starts nothing", async () => {
		flag("sudoers-missing");
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view).toMatchObject({
			state: "failed",
			message: "passwordless sudo is not set up for the upgrade",
		});
		expect(files("started-with")).toEqual([]);
		expect(run.collected).toEqual([]);
	});

	test("when the account cannot read the journal the line it is going to run (the file variant) is probed too, and a refusal of that line starts nothing", async () => {
		flag("journal-denied");
		flag("file-line-missing");
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view).toMatchObject({
			state: "failed",
			message: "passwordless sudo is not set up for the upgrade",
		});
		expect(files("started-with")).toEqual([]);
		expect(vmUpgradeStarted(run.view.steps)).toBe("no");
		expect(read("calls.log")).toContain("StandardOutput=truncate");
	});

	test("with a readable journal the one line it runs is the one that was probed, so there is no second question", async () => {
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view.state).toBe("succeeded");
		const probes = read("calls.log")
			.split("\n")
			.filter((l) => l.startsWith("sudo -n -l"));
		expect(probes).toHaveLength(1);
	});

	test("a start that sudo refuses at the last moment (the sudoers line went away) is the same refusal", async () => {
		// the probe passes, the start is refused
		flag("start-refused");
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view.state).toBe("failed");
		expect(run.view.message).toContain("passwordless sudo is not set up");
	});

	test("the job still takes the default: without noPassword it is byte for byte the old behaviour", async () => {
		flag("nopasswd");
		const run = await runUpgrade();
		expect(read("calls.log")).toContain("sudo -n true");
		expect(read("started-with")).toContain("-S -p  sh -c systemd-run");
		expect(run.view.state).toBe("succeeded");
	});
});

describe("whether the unit was started (auto-update reads it after a failure: a VM is only taken back when something changed)", () => {
	test("a success is started", async () => {
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(vmUpgradeStarted(run.view.steps)).toBe("yes");
	});

	test("a refusal at the sudo probe, or an upgrade already running, never reached the start", async () => {
		flag("sudoers-missing");
		const refused = await runUpgrade({ params: { noPassword: true } });
		expect(refused.view.state).toBe("failed");
		expect(vmUpgradeStarted(refused.view.steps)).toBe("no");
		rmSync(join(state, "sudoers-missing"));
		flag("already-active");
		const busy = await runUpgrade({ params: { noPassword: true } });
		expect(busy.view.message).toContain("already running");
		expect(vmUpgradeStarted(busy.view.steps)).toBe("no");
	});

	test("a start that sudo refuses did not start the unit", async () => {
		flag("start-refused");
		const run = await runUpgrade({ params: { noPassword: true } });
		expect(run.view.state).toBe("failed");
		expect(vmUpgradeStarted(run.view.steps)).toBe("no");
	});

	test("a start that exits non-zero did not start the unit either", async () => {
		flag("start-fails");
		flag("nopasswd");
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("failed");
		expect(vmUpgradeStarted(run.view.steps)).toBe("no");
	});

	test("the step states decide: pending or failed start = no, a start that was issued and not answered = unknown, anything after it = yes", () => {
		const s = (...states: JobStep["state"][]): JobStep[] =>
			states.map((state, i) => ({ label: `s${i}`, state }));
		expect(
			vmUpgradeStarted(s("running", "pending", "pending", "pending")),
		).toBe("no");
		expect(vmUpgradeStarted(s("done", "pending", "pending", "pending"))).toBe(
			"no",
		);
		expect(vmUpgradeStarted(s("done", "failed", "pending", "pending"))).toBe(
			"no",
		);
		expect(vmUpgradeStarted(s("done", "running", "pending", "pending"))).toBe(
			"unknown",
		);
		expect(vmUpgradeStarted(s("done", "done", "running", "pending"))).toBe(
			"yes",
		);
		expect(vmUpgradeStarted(s("done", "done", "done", "done"))).toBe("yes");
		expect(vmUpgradeStarted([])).toBe("unknown");
	});
});

describe("with sudo that asks for a password", () => {
	test("writes exactly the password and a newline to stdin, and the password is nowhere else", async () => {
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("succeeded");
		expect(run.view.result).toEqual({ ok: true, sudo: "password" });
		const stdins = files("stdin.");
		expect(stdins).toHaveLength(1);
		expect(read(stdins[0] as string)).toBe(`${PASSWORD}\n`);
		expect(run.audits[0]).toEqual({
			action: "maintenance.vm.upgrade.sudo",
			detail: { sudo: "password" },
		});
		expect(run.sudo.size()).toBe(0);
		expectNoPasswordAnywhere(run);
		// the job's parameters hold the machine and nothing else
		expect(JSON.parse(run.paramsJson)).toEqual({ machineId: MACHINE_ID });
	});

	test("the password is overwritten after use", async () => {
		const fill = vi.spyOn(Buffer.prototype, "fill");
		await runUpgrade({ password: PASSWORD });
		expect(fill).toHaveBeenCalledWith(0);
	});

	test("a wrong password ends the run with 'sudo refused the password' and nothing is retried", async () => {
		const run = await runUpgrade({ password: "not-the-password-1" });
		expect(run.view).toMatchObject({
			state: "failed",
			message: "sudo refused the password",
		});
		expect(files("stdin.")).toHaveLength(1);
		expect(read("calls.log").match(/sudo -S/g)).toHaveLength(1);
		expect(run.collected).toEqual([]);
		expect(run.audits.map((a) => a.action)).toEqual([
			"maintenance.vm.upgrade.sudo",
			"maintenance.vm.upgrade.failed",
		]);
		const corpus = JSON.stringify([run.view, run.audits, run.log]);
		expect(corpus).not.toContain("not-the-password-1");
		expect(run.sudo.size()).toBe(0);
	});

	test("no password when sudo needs one fails without trying", async () => {
		const run = await runUpgrade();
		expect(run.view).toMatchObject({
			state: "failed",
			message: "sudo needs a password in dev-vm",
		});
		expect(read("calls.log")).not.toContain("sudo -S");
	});

	test("an error that quotes the password is scrubbed (a VM can echo anything)", async () => {
		flag("start-fails");
		// the stand-in's failure text is replaced by one that echoes the password
		writeFileSync(
			join(tmp, "bin", "sudo"),
			(STUBS.sudo as string)
				.replace(
					'echo "sudo: systemd-run: command not found" >&2',
					`echo "boom ${PASSWORD} boom" >&2`,
				)
				.replace(
					'echo "sudo: systemd-run: command not found" >&2',
					`echo "boom ${PASSWORD} boom" >&2`,
				),
		);
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("failed");
		expect(run.view.message).toMatch(/couldn't start the upgrade in dev-vm/);
		expectNoPasswordAnywhere(run);
	});

	test("the unit's own output that contains the password is scrubbed in the log", async () => {
		flag(
			"unit-lines",
			`Reading package lists...\nsomebody typed ${PASSWORD} here\nneo-apt-exit 0\n`,
		);
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("succeeded");
		expect(run.log).toContain("somebody typed *** here");
		expectNoPasswordAnywhere(run);
	});

	test("a start that fails for another reason says so, with what the VM said", async () => {
		flag("start-fails");
		const run = await runUpgrade({ password: PASSWORD });
		expect(run.view.state).toBe("failed");
		expect(run.view.message).toBe(
			"couldn't start the upgrade in dev-vm: sudo: systemd-run: command not found",
		);
	});
});

describe("the job kind", () => {
	test("is inProcess, takes only the machine, and has no way to carry a password", () => {
		const kind = createVmAptUpgradeJob(() => {
			throw new Error("no deps needed");
		});
		expect(kind.inProcess).toBe(true);
		expect(kind.kind).toBe("maintenance.vm.upgrade");
		expect(kind.params.safeParse({ machineId: MACHINE_ID }).success).toBe(true);
		expect(
			kind.params.safeParse({ machineId: MACHINE_ID, password: "x" }).success,
		).toBe(false);
	});

	test("runs in this process although the job service hands jobs to a runner", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const started: string[] = [];
		const service = new JobService({
			db,
			root: jobsRoot,
			clock: () => 1,
			mode: "runner",
			runner: {
				async start(spec) {
					started.push(spec.id);
				},
				async attach() {
					return null;
				},
				async cancel() {},
			},
			host: createHost({ NEO_HOST: "mock" }),
		});
		service.register(
			createVmAptUpgradeJob(() => ({
				terminal: {
					spawnRemote: async () => {
						throw new Error("unreachable in this test");
					},
				},
				machines: () => [machine],
				coverage: () => ({ covered: true, reason: null }),
				sudo: createSudoPasswords(),
				collect: async () => {},
				audit: () => {},
			})) as never,
		);
		const view = await service.start("maintenance.vm.upgrade", {
			machineId: MACHINE_ID,
		});
		await service.ended(view.id);
		expect(started).toEqual([]);
		expect(service.get(view.id)?.state).toBe("failed");
	});
});

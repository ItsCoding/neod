import { createInterface } from "node:readline";
import type { RemoteProcess, TerminalDriver } from "@neo/host";
import {
	type Machine,
	NeoError,
	VM_APT_EXIT_MARKER,
	VM_APT_LOG_FILE,
	VM_APT_UNIT,
	VM_APT_UPGRADE_SCRIPT,
	VM_APT_UPGRADE_SCRIPT_FILE,
	VM_AUTO_SUDO_COMMANDS,
} from "@neo/shared";
import { z } from "zod";
import type { SudoPasswords } from "../../maintenance/sudo.js";
import { defineJob, type JobContext } from "../service.js";

/**
 * The machine, and whether sudo is passwordless for the exact command lines of auto-update (`noPassword`). The sudo password is
 * never a parameter (they are kept in the database and in params.json).
 */
export const VmAptUpgradeParams = z.strictObject({
	machineId: z.string().uuid(),
	/** Auto-update: never reads a held password; runs `sudo -n` with the exact argv of `VM_AUTO_SUDO_COMMANDS`. */
	noPassword: z.boolean().optional(),
});
export type VmAptUpgradeParams = z.infer<typeof VmAptUpgradeParams>;

export interface VmAptUpgradeDeps {
	terminal: Required<Pick<TerminalDriver, "spawnRemote">>;
	machines: () => Machine[];
	coverage: (machine: Machine) => { covered: boolean; reason: string | null };
	sudo: SudoPasswords;
	/** The collection after the run (a failure of it never fails the run). */
	collect: (machineId: string) => Promise<unknown>;
	/** An audit row: names and ids only. */
	audit: (
		action: string,
		target: string,
		detail: Record<string, unknown>,
	) => void;
	/** How often the unit's state is read. Default 2 s. */
	pollMs?: number;
	/** How long after the unit ended the log follower is given to print the last lines. Default 5 s. */
	drainMs?: number;
	/** The run is no longer followed after this long. Default 3 h. */
	maxMs?: number;
}

const STEPS = ["Check sudo", "Start the upgrade", "Install", "Check again"];

/**
 * After a failed job: whether the upgrade unit was started in the VM, from the states of the steps. "no": the job stopped
 * before the start (a refusal at the sudo probe, an upgrade already running) or the start command was refused or exited
 * non-zero, so nothing in the guest changed. "unknown": the start command was issued and the job lost its answer (the
 * connection broke), so the unit may be running. "yes": it was started.
 */
export function vmUpgradeStarted(
	steps: ReadonlyArray<{ state: "pending" | "running" | "done" | "failed" }>,
): "yes" | "no" | "unknown" {
	const start = steps[1]?.state;
	if (start === undefined) return "unknown";
	if (start === "pending" || start === "failed") return "no";
	return start === "running" ? "unknown" : "yes";
}
const MAX_CAPTURE = 64 * 1024;
const MAX_LINE = 4000;
const MAX_LOG_LINES = 50_000;
const MAX_POLL_FAILURES = 5;
/** The groups that let an account read every message of the journal (systemd's journalctl(1): adm, systemd-journal, wheel; root). */
const JOURNAL_GROUPS = new Set(["adm", "systemd-journal", "wheel", "root"]);
const STILL_RUNNING = new Set([
	"active",
	"activating",
	"deactivating",
	"reloading",
]);
const CURSOR =
	/^s=[0-9a-f]{1,64};i=[0-9a-f]{1,32};b=[0-9a-f]{1,64};m=[0-9a-f]{1,32};t=[0-9a-f]{1,32};x=[0-9a-f]{1,32}$/;
const SUDO_REFUSED =
	/incorrect password|Sorry, try again|no password was provided|a password is required|authentication failure/i;

const NOT_SET_UP = "passwordless sudo is not set up for the upgrade";

interface Captured {
	code: number;
	stdout: string;
	stderr: string;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

/**
 * Runs `apt-get update` and `upgrade` in a Debian VM, as a systemd unit there, over neo's ssh account (spec 5.2). The sudo
 * password, when the VM needs one, is taken from memory (`SudoPasswords`), written to ssh's standard input and nowhere
 * else, and overwritten afterwards. Every line the job logs or fails with is scrubbed of it as well.
 */
export function createVmAptUpgradeJob(getDeps: () => VmAptUpgradeDeps) {
	return defineJob({
		kind: "maintenance.vm.upgrade",
		params: VmAptUpgradeParams,
		// Needs the server's memory (the password), its terminal driver and keys, and the collector.
		inProcess: true,
		steps: () => STEPS,
		target: (p) =>
			getDeps()
				.machines()
				.find((m) => m.id === p.machineId)?.name ?? null,
		run: (ctx) => run(ctx, getDeps()),
	});
}

async function run(
	ctx: JobContext<VmAptUpgradeParams>,
	deps: VmAptUpgradeDeps,
): Promise<Record<string, unknown>> {
	const machine = deps.machines().find((m) => m.id === ctx.params.machineId);
	if (!machine) throw new NeoError("NOT_FOUND", "No such machine");
	const name = machine.name;
	// The password, as the router put it. The router puts it right after `jobs.start` returns, which is before this job gets
	// to its first timer: wait for that, then take it (so no entry outlives the job). It is used only when sudo asks for it.
	await new Promise<void>((resolve) => setImmediate(resolve));
	// Auto-update runs without a password, so nothing held is read for it.
	const noPassword = ctx.params.noPassword === true;
	const held = noPassword ? null : deps.sudo.take(ctx.id);
	let secret: string | null = held ? held.toString("utf8") : null;
	const scrub = (text: string): string =>
		secret ? text.split(secret).join("***") : text;
	let logged = 0;
	const log = (line: string) => {
		logged += 1;
		if (logged > MAX_LOG_LINES) {
			if (logged === MAX_LOG_LINES + 1)
				ctx.log("(the log is cut here; the rest is in the VM's journal)");
			return;
		}
		ctx.log(scrub(line.slice(0, MAX_LINE)));
	};
	const followers = new Set<RemoteProcess>();
	const fail = (
		code: ConstructorParameters<typeof NeoError>[0],
		text: string,
	) => new NeoError(code, scrub(text).replace(/\s+/g, " ").slice(0, 300));

	/** One command in the VM, to its end. */
	async function exec(
		command: string[],
		stdin?: Buffer | null,
	): Promise<Captured> {
		const proc = await deps.terminal.spawnRemote({ target: name, command });
		const onAbort = () => proc.kill();
		if (ctx.signal.aborted) onAbort();
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		let stdout = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			if (stdout.length < MAX_CAPTURE) stdout += chunk;
		});
		if (stdin) {
			// The password and its newline, as two writes: no copy of it is made here.
			proc.stdin.write(stdin);
			proc.stdin.write("\n");
		}
		proc.stdin.end();
		const exit = await proc.exited;
		ctx.signal.removeEventListener("abort", onAbort);
		if (ctx.signal.aborted) throw fail("UNAVAILABLE", "Stopped");
		if (exit.failure) throw fail("UNAVAILABLE", exit.failure.message);
		return { code: exit.code ?? 1, stdout, stderr: exit.stderr };
	}

	/** A long-running command whose lines go to `onLine`. */
	async function follow(
		command: string[],
		onLine: (line: string) => void,
	): Promise<RemoteProcess> {
		const proc = await deps.terminal.spawnRemote({ target: name, command });
		followers.add(proc);
		proc.stdin.end();
		proc.stdout.setEncoding("utf8");
		createInterface({ input: proc.stdout, crlfDelay: Number.POSITIVE_INFINITY })
			.on("line", onLine)
			.on("error", () => {});
		void proc.exited.finally(() => followers.delete(proc));
		return proc;
	}

	let exitCode = null as number | null;
	const onUnitLine = (line: string) => {
		const m = new RegExp(`^${VM_APT_EXIT_MARKER} (\\d{1,3})$`).exec(line);
		if (m?.[1]) {
			exitCode = Number(m[1]);
			return;
		}
		log(line);
	};

	let sudoMode: "nopasswd" | "password" | "none" = "none";
	try {
		const live = deps.coverage(machine);
		if (!live.covered)
			throw fail(
				"CONFLICT",
				`${name} is not covered: ${live.reason ?? "unknown"}`,
			);

		// ---- 1. sudo ----
		ctx.step(0, "running");
		ctx.progress(null, `Checking ${name}`);
		const active = await exec(["systemctl", "is-active", VM_APT_UNIT]);
		if (STILL_RUNNING.has(active.stdout.trim()))
			throw fail("CONFLICT", `an upgrade is already running in ${name}`);
		// Auto-update asks whether the exact upgrade line is allowed (`sudo -l` matches, it runs nothing); the plain probe `sudo -n
		// true` would say nothing about the four lines of the sudoers file.
		const probe = noPassword
			? await exec([
					"sudo",
					"-n",
					"-l",
					...VM_AUTO_SUDO_COMMANDS.upgradeJournal,
				])
			: await exec(["sudo", "-n", "true"]);
		const needsPassword = probe.code !== 0;
		if (noPassword && needsPassword) throw fail("FORBIDDEN", NOT_SET_UP);
		if (needsPassword && !held)
			throw fail("FORBIDDEN", `sudo needs a password in ${name}`);
		sudoMode = needsPassword ? "password" : "nopasswd";
		log(
			needsPassword
				? "sudo asks for a password; using the one given for this run"
				: noPassword
					? "passwordless sudo is set up for the upgrade"
					: "sudo needs no password",
		);
		deps.audit("maintenance.vm.upgrade.sudo", name, { sudo: sudoMode });
		ctx.step(0, "done");

		// ---- 2. where the log comes from, then start the unit ----
		ctx.step(1, "running");
		ctx.progress(null, `Starting the upgrade in ${name}`);
		// Whether the account reads the whole system journal is a matter of its groups. journalctl itself cannot tell: for an
		// account that may not read it, `journalctl -u <unit>` prints nothing and no hint (seen on Debian 13), exactly like a
		// unit that never ran.
		const groups = await exec(["id", "-nG"]);
		const mayReadJournal =
			groups.code === 0 &&
			groups.stdout
				.trim()
				.split(/\s+/)
				.some((g) => JOURNAL_GROUPS.has(g));
		const journal = await exec([
			"journalctl",
			"-n0",
			"-u",
			VM_APT_UNIT,
			"--show-cursor",
			"-o",
			"cat",
			"--no-pager",
		]);
		const readable =
			mayReadJournal &&
			journal.code === 0 &&
			!/not seeing messages|no journal files/i.test(journal.stderr);
		const cursor = /^-- cursor: (\S+)$/m.exec(journal.stdout)?.[1];
		const startFrom = readable && cursor && CURSOR.test(cursor) ? cursor : null;
		// The probe above asked about the journal line. When the account cannot read the journal the file line is what runs, so
		// that is the line to ask about now (nothing has started yet: a refusal changes nothing in the VM).
		if (noPassword && !readable) {
			const fileProbe = await exec([
				"sudo",
				"-n",
				"-l",
				...VM_AUTO_SUDO_COMMANDS.upgradeFile,
			]);
			if (fileProbe.code !== 0) {
				ctx.step(1, "failed");
				throw fail("FORBIDDEN", NOT_SET_UP);
			}
		}
		log(
			readable
				? "following the journal of the unit"
				: "the account cannot read the journal: following a log file",
		);
		const start = noPassword
			? await exec([
					"sudo",
					"-n",
					...(readable
						? VM_AUTO_SUDO_COMMANDS.upgradeJournal
						: VM_AUTO_SUDO_COMMANDS.upgradeFile),
				])
			: await exec(
					[
						"sudo",
						"-S",
						"-p",
						"",
						"sh",
						"-c",
						readable ? VM_APT_UPGRADE_SCRIPT : VM_APT_UPGRADE_SCRIPT_FILE,
					],
					needsPassword ? held : null,
				);
		// The password has done its work.
		held?.fill(0);
		if (start.code !== 0) {
			// the unit was not started: what auto-update finds out after a failure (`vmUpgradeStarted`)
			ctx.step(1, "failed");
			if (noPassword && SUDO_REFUSED.test(start.stderr))
				throw fail("FORBIDDEN", NOT_SET_UP);
			if (SUDO_REFUSED.test(start.stderr))
				throw fail("FORBIDDEN", "sudo refused the password");
			throw fail(
				"UNAVAILABLE",
				`couldn't start the upgrade in ${name}: ${start.stderr.trim() || `exit ${start.code}`}`,
			);
		}
		ctx.step(1, "done");

		// ---- 3. follow it ----
		ctx.step(2, "running");
		ctx.progress(null, `Installing updates in ${name}`);
		await follow(
			readable
				? [
						"journalctl",
						"-fu",
						VM_APT_UNIT,
						"-o",
						"cat",
						"--no-pager",
						...(startFrom ? [`--after-cursor=${startFrom}`] : ["-n", "all"]),
					]
				: ["tail", "-n", "+1", "-F", VM_APT_LOG_FILE],
			onUnitLine,
		);
		const deadline = Date.now() + (deps.maxMs ?? 3 * 3_600_000);
		let failures = 0;
		let lastShow: Record<string, string> = {};
		for (;;) {
			await sleep(deps.pollMs ?? 2000, ctx.signal);
			if (ctx.signal.aborted) throw fail("UNAVAILABLE", "Stopped");
			if (Date.now() > deadline)
				throw fail(
					"UNAVAILABLE",
					`stopped following the upgrade in ${name}; it may still be running, the next check shows the outcome`,
				);
			let state: string | undefined;
			try {
				const shown = await exec([
					"systemctl",
					"show",
					VM_APT_UNIT,
					"-p",
					"ActiveState,Result,ExecMainStatus",
				]);
				failures = 0;
				lastShow = Object.fromEntries(
					shown.stdout
						.split("\n")
						.map((l) => l.split("=", 2) as [string, string])
						.filter(([k, v]) => k && v !== undefined),
				);
				state = lastShow.ActiveState;
			} catch (error) {
				if (ctx.signal.aborted) throw error;
				failures += 1;
				if (failures >= MAX_POLL_FAILURES)
					throw fail(
						"UNAVAILABLE",
						`lost the connection to ${name}; the upgrade may still be running, the next check shows the outcome`,
					);
				continue;
			}
			if (state === undefined || !STILL_RUNNING.has(state)) break;
		}
		// The unit is over: its last lines are on their way.
		const drainUntil = Date.now() + (deps.drainMs ?? 5000);
		while (exitCode === null && Date.now() < drainUntil && !ctx.signal.aborted)
			await sleep(50, ctx.signal);
		for (const proc of followers) proc.kill();

		// The unit is collected when it ends, so systemd keeps no result: the shell of the unit prints it as its last line.
		let code = exitCode;
		if (code === null && lastShow.ActiveState === "failed") {
			const status = Number(lastShow.ExecMainStatus);
			code = Number.isInteger(status) && status > 0 ? status : 1;
		}
		if (code === null)
			throw fail(
				"UNAVAILABLE",
				`the upgrade in ${name} ended, but its result could not be read; the next check shows the outcome`,
			);
		if (code !== 0)
			throw fail("UNAVAILABLE", `apt-get ended with code ${code} in ${name}`);
		ctx.step(2, "done");

		// ---- 4. look again ----
		ctx.step(3, "running");
		ctx.progress(null, `Checking ${name} again`);
		try {
			await deps.collect(machine.id);
		} catch {
			log("could not collect the updates of the VM afterwards");
		}
		ctx.step(3, "done");
		return { ok: true, sudo: sudoMode };
	} catch (error) {
		const message = scrub(
			error instanceof Error ? error.message : "The upgrade failed",
		);
		try {
			deps.audit("maintenance.vm.upgrade.failed", name, {
				sudo: sudoMode,
				reason: message.slice(0, 200),
			});
		} catch {
			// an audit that cannot be written does not hide the failure
		}
		if (error instanceof NeoError) throw fail(error.code, error.message);
		throw fail("INTERNAL", message);
	} finally {
		for (const proc of followers) proc.kill();
		held?.fill(0);
		secret = null;
		deps.sudo.take(ctx.id)?.fill(0);
	}
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its dependencies (`maintenance/wiring.ts`). */
export const vmAptUpgradeJob = createVmAptUpgradeJob(() => {
	throw new Error(
		"the VM upgrade runs inside neo-server, with Maintenance wired in",
	);
});

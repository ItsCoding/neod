import { HELPER_OPS, helperOpTimeoutMs, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { didNotFinish } from "./child.js";
import {
	createHostSettingsModule,
	type HostSettingsDeps,
} from "./host-settings.js";
import type { ChildCall, RunChild } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import { NOTHING_RUNS } from "./systemd-standin.js";

const ZONES = "Africa/Cairo\nEurope/Berlin\nUTC\n";

/** `systemctl show` of one unit, as it prints it. */
const unit = (id: string, active = "inactive", sub = "dead", load = "loaded") =>
	`Id=${id}\nLoadState=${load}\nActiveState=${active}\nSubState=${sub}\n`;

type Answer = {
	code?: number;
	stdout?: string;
	stderr?: string;
	/** As `runChild` rejects: a program that was killed at its limit, or never started. */
	throws?: Error;
};

/** A stand-in for `runChild`: records every call, answers by the verb. */
function rig(
	answers: Record<string, Answer> = {},
	deps: HostSettingsDeps = {},
) {
	const calls: ChildCall[] = [];
	const run: RunChild = async (call) => {
		calls.push(call);
		const name = call.file.split("/").at(-1) as string;
		const verb =
			name === "systemd-run"
				? "systemd-run"
				: (call.args.find((a) => !a.startsWith("-")) as string);
		const answer = answers[verb] ?? {
			stdout: verb === "list-timezones" ? ZONES : "",
		};
		if (answer.throws) throw answer.throws;
		return {
			code: answer.code ?? 0,
			stdout: `${verb === "show" ? `${NOTHING_RUNS}\n` : ""}${answer.stdout ?? ""}`,
			stderr: answer.stderr ?? "",
		};
	};
	const module = createHostSettingsModule({
		run,
		newId: () => "abc123",
		isFile: async () => true,
		...deps,
	});
	const argvOf = () => calls.map((c) => [c.file, ...c.args]);
	const changing = () =>
		argvOf().filter(
			(a) => !a.includes("show") && !a.includes("list-timezones"),
		);
	return { calls, module, argvOf, changing };
}

const set = (r: ReturnType<typeof rig>, zone: string) =>
	r.module.ops["host.timezone.set"]?.({ zone });

describe("host.timezone.set", () => {
	test("sets a listed zone with a fixed argv, and restarts nothing by itself", async () => {
		const r = rig();
		await expect(set(r, "Europe/Berlin")).resolves.toEqual({ ok: true });
		expect(r.argvOf().slice(1)).toEqual([
			["/usr/bin/timedatectl", "--no-ask-password", "list-timezones"],
			[
				"/usr/bin/timedatectl",
				"--no-ask-password",
				"set-timezone",
				"--",
				"Europe/Berlin",
			],
		]);
	});

	test("a zone the host lists but times cannot be computed in is refused, and nothing is set", async () => {
		const r = rig({ "list-timezones": { stdout: "Factory\nUTC\n" } });
		await expect(set(r, "Factory")).rejects.toMatchObject({ code: "INVALID" });
		expect(r.changing()).toEqual([]);
	});

	test.each([
		"../../etc/passwd",
		"Europe/../../etc",
		"/etc/localtime",
		"UTC\n",
	])("%j is refused and nothing runs", async (zone) => {
		const r = rig();
		await expect(set(r, zone)).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});

	test.each(["Mars/Olympus", "Europe", "europe/berlin", "--help"])(
		"%s, which the host does not list, sets nothing",
		async (zone) => {
			const r = rig();
			await expect(set(r, zone)).rejects.toMatchObject({
				code: "INVALID",
				message: "That time zone is not in the host's list",
			});
			expect(r.changing()).toEqual([]);
		},
	);

	test.each([
		["neo-update.service", "active", "running"],
		["neo-update.service", "activating", "start"],
		["neo-self-restore.service", "active", "running"],
		["neo-apt-upgrade.service", "activating", "start"],
	])("refused while %s is %s", async (id, active, sub) => {
		const r = rig({ show: { stdout: unit(id, active, sub) } });
		await expect(set(r, "UTC")).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.changing()).toEqual([]);
	});

	test("an apt unit that only stayed active after its run does not count", async () => {
		const r = rig({
			show: {
				stdout: unit("neo-apt-security-on.service", "active", "exited"),
			},
		});
		await expect(set(r, "UTC")).resolves.toEqual({ ok: true });
	});

	test("not knowing whether an update runs is a reason not to start", async () => {
		const r = rig({ show: { code: 1 } });
		await expect(set(r, "UTC")).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.changing()).toEqual([]);
	});

	test("an unreadable list sets nothing", async () => {
		const r = rig({ "list-timezones": { code: 1 } });
		await expect(set(r, "UTC")).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.changing()).toEqual([]);
	});

	test("a zone the host does not take says why, and neod is not restarted", async () => {
		const r = rig({
			"set-timezone": { code: 1, stderr: "Failed to set time zone: denied\n" },
		});
		await expect(set(r, "UTC")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"The host did not take the time zone: Failed to set time zone: denied",
		});
		expect(r.changing().some((a) => a[0] === "/usr/bin/systemd-run")).toBe(
			false,
		);
	});
});

describe("the time neod waits for a change", () => {
	test("is longer than the steps together, for the zone and for the name", async () => {
		const zone = rig();
		await zone.module.ops["host.timezone.set"]?.({ zone: "Europe/Berlin" });
		const name = rig();
		await name.module.ops["host.name.set"]?.({ name: "attic" });
		for (const [op, r] of [
			["host.timezone.set", zone],
			["host.name.set", name],
		] as const) {
			const steps = r.calls.reduce((sum, c) => sum + (c.timeoutMs ?? 0), 0);
			expect(r.calls.length, op).toBeGreaterThan(1);
			expect(helperOpTimeoutMs(op), op).toBeGreaterThan(steps);
		}
	});
});

describe("host.neod.restart", () => {
	const restart = (r: ReturnType<typeof rig>) =>
		r.module.ops["host.neod.restart"]?.({});

	test("may take longer than its steps together, so that neod never hears of a failure and is restarted later", async () => {
		const r = rig();
		await restart(r);
		const steps = r.calls.reduce((sum, call) => sum + (call.timeoutMs ?? 0), 0);
		expect(steps).toBeGreaterThan(0);
		expect(helperOpTimeoutMs("host.neod.restart")).toBeGreaterThan(steps);
	});

	test("a systemd-run that is killed at its limit may have been heard: the restart counts as asked for", async () => {
		const killed = (why: string) =>
			rig({ "systemd-run": { throws: new NeoError("UNAVAILABLE", why) } });
		// the words runChild itself says, so that a new wording there does not pass unseen here
		const r = killed(didNotFinish("systemd-run"));
		await expect(restart(r)).resolves.toEqual({ ok: true });
		const gone = killed("systemd-run could not be started");
		await expect(restart(gone)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("asks for a restart of neod a moment later, so that the answer gets out first", async () => {
		const r = rig();
		await expect(restart(r)).resolves.toEqual({ ok: true });
		expect(r.changing()).toEqual([
			[
				"/usr/bin/systemd-run",
				"--no-ask-password",
				"--quiet",
				"--collect",
				"--on-active=2s",
				"--timer-property=AccuracySec=100ms",
				"--unit=neod-restart-abc123",
				"--",
				"/usr/bin/systemctl",
				"try-restart",
				"neo.service",
			],
		]);
	});

	test("is refused while an update runs", async () => {
		const r = rig({
			show: { stdout: unit("neo-update.service", "activating", "start") },
		});
		await expect(restart(r)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.changing()).toEqual([]);
	});

	test("that cannot be asked for says so", async () => {
		const r = rig({ "systemd-run": { code: 1 } });
		await expect(restart(r)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("host.ntp.set", () => {
	test.each([
		[true, "true"],
		[false, "false"],
	])(
		"enabled %s is timedatectl set-ntp %s and no restart",
		async (enabled, word) => {
			const r = rig();
			await expect(
				r.module.ops["host.ntp.set"]?.({ enabled }),
			).resolves.toEqual({ ok: true });
			expect(r.argvOf()).toEqual([
				["/usr/bin/timedatectl", "--no-ask-password", "set-ntp", word],
			]);
		},
	);

	test("a host without a time service gives its own words", async () => {
		const r = rig({
			"set-ntp": {
				code: 1,
				stderr: "Failed to set ntp: NTP not supported\n",
			},
		});
		await expect(
			r.module.ops["host.ntp.set"]?.({ enabled: true }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"The host did not change automatic time: Failed to set ntp: NTP not supported",
		});
	});
});

describe("host.name.set", () => {
	const rename = (r: ReturnType<typeof rig>, name: string) =>
		r.module.ops["host.name.set"]?.({ name });

	test("runs the root's own script in a unit of its own, with the name as one argument", async () => {
		const r = rig();
		await expect(rename(r, "attic")).resolves.toEqual({ ok: true });
		expect(r.changing()).toEqual([
			[
				"/usr/bin/systemd-run",
				"--no-ask-password",
				"--quiet",
				"--wait",
				"--collect",
				"--pipe",
				"--unit=neod-rename-abc123",
				"--",
				"/usr/local/lib/neo/host/set-name.sh",
				"attic",
			],
		]);
	});

	test.each([
		"",
		"-attic",
		"--unit=x",
		"attic\nx",
		"at tic",
		"../x",
		"localhost",
		"42",
		"Attic",
	])("%j is refused and nothing runs", async (name) => {
		const r = rig();
		await expect(rename(r, name)).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});

	test("is refused while an update or a restore runs", async () => {
		const r = rig({
			show: {
				stdout: unit("neo-update.service", "activating", "start"),
			},
		});
		await expect(rename(r, "attic")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.changing()).toEqual([]);
	});

	test("a host without the script says what to do, and runs nothing", async () => {
		const r = rig({}, { isFile: async () => false });
		await expect(rename(r, "attic")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Run the installer"),
		});
		expect(r.changing()).toEqual([]);
	});

	test("a step that failed says which and that renaming again finishes it", async () => {
		const r = rig({
			"systemd-run": {
				code: 1,
				stderr: "set-name: refusing to empty /etc/hosts\n",
			},
		});
		await expect(rename(r, "attic")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"The server was not renamed all the way: refusing to empty /etc/hosts. Rename it again to finish.",
		});
	});

	test.each([
		[4, "An earlier rename is still running on the server"],
		[5, "cloud-init writes /etc/hosts"],
	])("the script's status %i is a plain refusal", async (code, said) => {
		const r = rig({ "systemd-run": { code, stderr: "set-name: no\n" } });
		await expect(rename(r, "attic")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining(said),
		});
	});
});

describe("the operations in the helper", () => {
	test("are answered by the helper, and check runs nothing", async () => {
		const handlers = createOps(defaultOpsDeps(() => "1"));
		for (const op of [
			"host.settings.check",
			"host.timezone.set",
			"host.ntp.set",
			"host.name.set",
			"host.neod.restart",
		] as const) {
			expect(handlers[op]).toBeTypeOf("function");
			expect(helperOpTimeoutMs(op)).toBeGreaterThan(0);
		}
		await expect(
			runOp(handlers, "host.settings.check", {}),
		).resolves.toMatchObject({ result: { ok: true } });
		await expect(
			runOp(handlers, "host.timezone.set", { zone: "../UTC" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(Object.keys(HELPER_OPS["host.ntp.set"].args.shape)).toEqual([
			"enabled",
		]);
	});

	test("write no unit file", () => {
		expect(createHostSettingsModule().unitNames).toEqual([]);
	});
});

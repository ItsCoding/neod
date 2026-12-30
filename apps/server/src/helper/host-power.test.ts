import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HELPER_OPS,
	type HelperOp,
	HelperServiceId,
	helperOpTimeoutMs,
	NeoError,
	ROOT_RUN_RULES,
	restartUnitsOf,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { didNotFinish } from "./child.js";
import { createHostPowerModule } from "./host-power.js";
import { createHostSettingsModule } from "./host-settings.js";
import { LIMITS } from "./limits.js";
import { createOpGate } from "./op-gate.js";
import type { Handlers } from "./ops.js";
import { createRunGuard } from "./run-guard.js";
import { createServiceRestartModule } from "./service-restart.js";
import { type StandInUnit, systemdStandIn } from "./systemd-standin.js";

// The restart and the switch-off of the host and the restarts of services, with stand-ins for systemd: none of these tests may ask,
// restart or stop anything of the computer it runs on.

let dir: string;
let envFile: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-host-power-"));
	envFile = join(dir, "neo.env");
	writeFileSync(envFile, "NEO_HOST=real\nNEO_PORT=8080\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const asWorker = () =>
	writeFileSync(envFile, "NEO_HOST=real\nNEO_ROLE=worker\n");

const EVERY_SERVICE: Record<string, StandInUnit> = Object.fromEntries(
	HelperServiceId.options
		.flatMap((id) => restartUnitsOf(id, "panel") ?? [])
		.map((unit) => [unit, { active: "active" }]),
);

function host(
	units: Record<string, StandInUnit> = {},
	dpkgBusy?: () => Promise<boolean>,
) {
	const systemd = systemdStandIn({ ...EVERY_SERVICE, ...units });
	const clock = { now: 1_700_000_000_000 };
	const waits: number[] = [];
	const now = () => clock.now;
	const gate = createOpGate(now);
	const deps = {
		run: systemd.run,
		gate,
		guard: createRunGuard({
			run: systemd.run,
			dpkgBusy,
			sleep: async (ms) => void waits.push(ms),
		}),
	};
	const ops = {
		...createHostPowerModule(deps).ops,
		...createServiceRestartModule({ ...deps, envFile, now }).ops,
		...createHostSettingsModule({ ...deps, newId: () => "0a1b2c" }).ops,
	} as Handlers;
	return { systemd, clock, waits, gate, ops };
}

const POWER = [
	["system.reboot", "reboot"],
	["system.poweroff", "poweroff"],
] as const;

describe("the restart and the switch-off of the host", () => {
	test.each(POWER)("%s is one fixed call", async (op, verb) => {
		const h = host();
		await expect(h.ops[op]({})).resolves.toEqual({ ok: true });
		expect(h.systemd.acts()).toEqual([
			[
				"/usr/bin/systemctl",
				"--no-pager",
				"--no-ask-password",
				"--no-block",
				verb,
			],
		]);
	});

	test.each(POWER)("%s works on a second box too", async (op) => {
		asWorker();
		await expect(host().ops[op]({})).resolves.toEqual({ ok: true });
	});

	test("after one of them neither comes again within a minute", async () => {
		for (const [first] of POWER)
			for (const [second] of POWER) {
				const h = host();
				await h.ops[first]({});
				h.clock.now += 59_000;
				await expect(h.ops[second]({})).rejects.toMatchObject({
					code: "CONFLICT",
				});
				expect(h.systemd.acts()).toHaveLength(1);
				h.clock.now += 2000;
				await expect(h.ops[second]({})).resolves.toEqual({ ok: true });
			}
	});

	test("asked for twice at once, it goes out once", async () => {
		const h = host();
		const both = await Promise.allSettled([
			h.ops["system.reboot"]({}),
			h.ops["system.poweroff"]({}),
		]);
		expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(h.systemd.acts()).toHaveLength(1);
	});

	test("refused by systemd, it may be asked for again; without an answer it may be on its way", async () => {
		const h = host();
		h.systemd.answer = 1;
		await expect(h.ops["system.reboot"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.systemd.answer = new NeoError(
			"UNAVAILABLE",
			"systemctl did not finish in time",
		);
		await expect(h.ops["system.reboot"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.systemd.answer = 0;
		await expect(h.ops["system.reboot"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("the operation's own time is above its steps, so that an error means nothing follows", () => {
		for (const [op] of POWER)
			expect(helperOpTimeoutMs(op)).toBeGreaterThan(
				10_000 + 3000 + 10_000 + LIMITS.hostPowerTimeoutMs,
			);
	});
});

/** What restarts or switches off something, and whether work on a disk is in its way. */
const VERBS: [string, (ops: Handlers) => Promise<unknown>, boolean][] = [
	["system.reboot", (o) => o["system.reboot"]({}), true],
	["system.poweroff", (o) => o["system.poweroff"]({}), true],
	["host.neod.restart", (o) => o["host.neod.restart"]({}), true],
	[
		"service.restart of the helper",
		(o) => o["service.restart"]({ service: "helper" }),
		true,
	],
	[
		"service.restart of another",
		(o) => o["service.restart"]({ service: "caddy" }),
		false,
	],
];

describe("what must not be cut", () => {
	const running = (rule: string): Record<string, StandInUnit> => ({
		[rule.replaceAll("*", "0123456789-abc-1.service")]: { active: "active" },
	});
	for (const [name, ask, byWork] of VERBS) {
		test.each(ROOT_RUN_RULES.map((r) => [r.unit, r.scope] as const))(
			`${name}: %s`,
			async (rule, scope) => {
				const h = host(running(rule));
				if (scope === "host" || byWork) {
					await expect(ask(h.ops)).rejects.toMatchObject({ code: "CONFLICT" });
					expect(h.systemd.acts()).toEqual([]);
				} else {
					await expect(ask(h.ops)).resolves.toMatchObject({ ok: true });
				}
			},
		);

		test(`${name}: a data disk that is open, a job and a short read are not in the way`, async () => {
			const h = host({
				"neo-data-disk-open@disk1.service": { active: "active" },
				"srv-disks-disk1.mount": { active: "active", sub: "mounted" },
				"neo-preboot-grubenv-0a1b2c3d.service": { active: "active" },
				"neo-smart-0123456789-abc-1.service": { active: "active" },
				"neo-job-abcdef012345.service": { active: "active" },
				// a run that is over
				"neo-apt-check.service": { active: "active", sub: "exited" },
			});
			await expect(ask(h.ops)).resolves.toMatchObject({ ok: true });
		});

		test(`${name}: a systemd that does not answer is a no`, async () => {
			for (const show of [
				{ code: 1, stdout: "" },
				{ code: 0, stdout: "" },
				{ code: 0, stdout: "Id=neo-update.service\nActiveState=inactive\n" },
			]) {
				const h = host();
				h.systemd.show = show;
				await expect(ask(h.ops)).rejects.toMatchObject({
					code: "UNAVAILABLE",
				});
				expect(h.systemd.acts()).toEqual([]);
			}
		});
	}

	test("a short look at a drive gets three seconds to end", async () => {
		const unit = "neo-drive-0123456789-abc-1.service";
		const h = host({ [unit]: { active: "active" } });
		let looks = 0;
		h.systemd.onShow = () => {
			looks += 1;
			if (looks === 2) delete h.systemd.units[unit];
		};
		await expect(h.ops["system.reboot"]({})).resolves.toEqual({ ok: true });
		expect(h.waits).toEqual([3000]);
		// anything else is not waited for
		const other = host({
			[unit]: { active: "active" },
			"neo-update.service": { active: "activating" },
		});
		await expect(other.ops["system.reboot"]({})).rejects.toThrow(
			"neod is being updated",
		);
		expect(other.waits).toEqual([]);
	});
});

describe("service.restart", () => {
	const restart = (h: ReturnType<typeof host>, service: HelperServiceId) =>
		h.ops["service.restart"]({ service });

	test.each(HelperServiceId.options)(
		"%s: a timer of systemd with fixed arguments",
		async (service) => {
			const h = host();
			await expect(restart(h, service)).resolves.toEqual({
				ok: true,
				at: h.clock.now,
			});
			expect(h.systemd.acts()).toEqual([
				[
					"/usr/bin/systemd-run",
					"--no-ask-password",
					"--quiet",
					"--collect",
					"--unit=neo-ops-restart",
					"--on-active=2s",
					"--timer-property=AccuracySec=100ms",
					"--",
					"/usr/bin/systemctl",
					"--no-ask-password",
					"restart",
					"--",
					...(restartUnitsOf(service, "panel") as string[]),
				],
			]);
		},
	);

	test("a second box restarts its helper and Tailscale, and refuses the rest", async () => {
		asWorker();
		for (const service of HelperServiceId.options) {
			const h = host();
			if (service === "helper" || service === "tailscaled")
				await expect(restart(h, service)).resolves.toMatchObject({ ok: true });
			else {
				await expect(restart(h, service)).rejects.toMatchObject({
					code: "FORBIDDEN",
				});
				expect(h.systemd.calls).toEqual([]);
			}
		}
	});

	test("a service that is not installed, or switched off, is not started by it", async () => {
		const gone = host({ "neo-dns-lan.service": { load: "not-found" } });
		await expect(restart(gone, "dns-lan")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const off = host({
			"neo-dns-lan.service": { active: "inactive", enabled: "disabled" },
		});
		await expect(restart(off, "dns-lan")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect([...gone.systemd.acts(), ...off.systemd.acts()]).toEqual([]);
		// one that failed, or should run and does not, is what a restart is for
		for (const unit of [
			{ active: "failed", enabled: "disabled" },
			{ active: "inactive", enabled: "enabled" },
		])
			await expect(
				restart(host({ "neo-dns-lan.service": unit }), "dns-lan"),
			).resolves.toMatchObject({ ok: true });
	});

	test("one that systemd started a moment ago is not started again, whatever the helper remembers", async () => {
		const began = 1_700_000_000_000;
		const h = host({
			"neo-caddy.service": { active: "active", since: began - 10_000 },
			"neo-helper.service": { active: "active", since: began - 1000 },
		});
		await expect(restart(h, "caddy")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "This service was started a moment ago",
		});
		expect(h.systemd.acts()).toEqual([]);
		h.clock.now += 21_000;
		await expect(restart(h, "caddy")).resolves.toMatchObject({ ok: true });
		// the helper is started by the very question
		await expect(
			restart(
				host({ "neo-helper.service": { active: "active", since: began } }),
				"helper",
			),
		).resolves.toMatchObject({ ok: true });
	});

	test("of several units, those that are there", async () => {
		const h = host({ "neo-drop-public.socket": { load: "not-found" } });
		await restart(h, "drop");
		expect(h.systemd.acts()[0]?.slice(-2)).toEqual([
			"--",
			"neo-drop-files.service",
		]);
	});

	test("the same one again only after half a minute, another at once", async () => {
		const h = host();
		await restart(h, "caddy");
		await expect(restart(h, "dns-lan")).resolves.toMatchObject({ ok: true });
		h.clock.now += 29_000;
		await expect(restart(h, "caddy")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.clock.now += 2000;
		await expect(restart(h, "caddy")).resolves.toMatchObject({ ok: true });
	});

	test("not taken by systemd, it may be asked for again; without an answer it counts as asked for", async () => {
		const h = host();
		h.systemd.answer = 1;
		await expect(restart(h, "caddy")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		h.systemd.answer = new NeoError(
			"UNAVAILABLE",
			"systemd-run did not finish in time",
		);
		await expect(restart(h, "caddy")).resolves.toMatchObject({ ok: true });
		h.systemd.answer = 0;
		await expect(restart(h, "caddy")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("not once the host is on its way down", async () => {
		const h = host();
		await h.ops["system.poweroff"]({});
		await expect(restart(h, "caddy")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(h.systemd.acts()).toHaveLength(1);
	});
});

describe("what the helper itself is in the middle of", () => {
	/** The operations of a helper with one more that ends when it is told to. */
	const busy = (op: HelperOp) => {
		const h = host();
		let end = () => {};
		const ops = h.gate.watch({
			...h.ops,
			[op]: () =>
				new Promise((resolve) => {
					end = () => resolve({ ok: true });
				}),
		} as unknown as Handlers);
		const run = ops[op] as unknown as (args: object) => Promise<unknown>;
		return { h, ops, start: () => run({}), end: () => end() };
	};

	test.each(VERBS)("%s waits for a change, not for a look", async (...verb) => {
		const [, ask, byWork] = verb;
		const change = busy("datadisk.attach");
		const running = change.start();
		if (byWork) {
			await expect(ask(change.ops)).rejects.toMatchObject({ code: "CONFLICT" });
			expect(change.h.systemd.acts()).toEqual([]);
		} else await expect(ask(change.ops)).resolves.toMatchObject({ ok: true });
		change.end();
		await running;
		if (byWork)
			await expect(ask(change.ops)).resolves.toMatchObject({ ok: true });

		const look = busy("disk.scan");
		void look.start();
		await expect(ask(look.ops)).resolves.toMatchObject({ ok: true });
	});

	test("once a restart is on its way no change begins, looks do", async () => {
		const { h, ops, start } = busy("neo.update.stage");
		await ops["system.reboot"]({});
		await expect(start()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const look = busy("disk.scan");
		await look.ops["system.reboot"]({});
		void look.start();
		// the host did not go down
		h.clock.now += LIMITS.hostPowerMinGapMs + 1;
		void start();
		await expect(ops["system.reboot"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("none begins between the look and the call either", async () => {
		const { h, ops, start } = busy("drive.format");
		let refused: Promise<unknown> | undefined;
		h.systemd.onShow = () => {
			refused ??= start().then(
				() => "began",
				() => "refused",
			);
		};
		await ops["system.poweroff"]({});
		expect(await refused).toBe("refused");
	});

	test("one that never ends is named, and holds a restart back only for its own time", async () => {
		const { h, ops, start } = busy("neo.update.stage");
		void start();
		const limit = helperOpTimeoutMs("neo.update.stage") as number;
		h.clock.now += limit;
		for (const ask of [
			() => ops["system.reboot"]({}),
			() => ops["system.poweroff"]({}),
			() => ops["service.restart"]({ service: "helper" }),
		])
			await expect(ask()).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringMatching(
					/\d+ (s|minutes) \(neo\.update\.stage\)/,
				),
			});
		expect(h.gate.atWork()).toMatchObject([
			{ op: "neo.update.stage", stuck: false },
		]);
		h.clock.now += 61_000;
		expect(h.gate.atWork()).toMatchObject([
			{ op: "neo.update.stage", stuck: true },
		]);
		// a restart of neod alone cures nothing in the helper
		await expect(ops["host.neod.restart"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(ops["system.reboot"]({})).resolves.toEqual({ ok: true });
	});

	test.each([
		["system.poweroff", {}],
		["service.restart", { service: "helper" }],
	] as const)("%s goes out past one that is stuck too", async (op, args) => {
		const { h, ops, start } = busy("neo.update.stage");
		void start();
		h.clock.now += (helperOpTimeoutMs("neo.update.stage") as number) + 61_000;
		await expect(ops[op](args as never)).resolves.toMatchObject({ ok: true });
		expect(h.systemd.acts()).toHaveLength(1);
	});

	test("one that is stuck does not cover another that is at work", async () => {
		const { h, ops, start } = busy("neo.update.stage");
		void start();
		h.clock.now += (helperOpTimeoutMs("neo.update.stage") as number) + 61_000;
		void start();
		await expect(ops["system.reboot"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a change that fails is over", async () => {
		const h = host();
		const ops = h.gate.watch({
			...h.ops,
			"drive.format": async () => {
				throw new NeoError("INVALID", "no");
			},
		} as unknown as Handlers);
		await ops["drive.format"]({} as never).catch(() => {});
		await expect(ops["system.reboot"]({})).resolves.toEqual({ ok: true });
	});
});

test("none of them takes more than an id: no unit, verb, path or option", () => {
	for (const op of ["system.reboot", "system.poweroff"] as const)
		for (const bad of [{ force: true }, { unit: "x" }, { delay: 1 }])
			expect(HELPER_OPS[op].args.safeParse(bad).success).toBe(false);
	for (const bad of ["ssh", "neo.service", "caddy --now", "../caddy", ""])
		expect(
			HELPER_OPS["service.restart"].args.safeParse({ service: bad }).success,
		).toBe(false);
});

describe("a package run by hand, of which no unit tells", () => {
	test.each(VERBS)("%s waits for dpkg's lock", async (...verb) => {
		const [, ask] = verb;
		let busy = true;
		const h = host({}, async () => busy);
		await expect(ask(h.ops)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/^Packages are being installed/),
		});
		expect(h.systemd.acts()).toEqual([]);
		busy = false;
		await expect(ask(h.ops)).resolves.toMatchObject({ ok: true });
	});
});

test.each(POWER)(
	"%s: systemd that takes too long is told apart from one that refuses",
	async (op) => {
		const clock = { now: 1_700_000_000_000 };
		const gate = createOpGate(() => clock.now);
		const ops = createHostPowerModule({
			gate,
			guard: { refuse: async () => {} },
			run: async () => {
				throw new NeoError("UNAVAILABLE", didNotFinish("systemctl"));
			},
		}).ops as Handlers;
		await expect(ops[op]({})).rejects.toThrow("systemd did not answer in time");
	},
);

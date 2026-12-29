import { describe, expect, test } from "vitest";
import { JobKind } from "./jobs.js";
import {
	HelperServiceId,
	HOST_STOP_EFFECT,
	holdsAutomaticRestart,
	hostStopEffect,
	hostStopOf,
	OPS_SERVICES,
	opsServicesOf,
	parseUnitBlocks,
	ROOT_RUN_RULES,
	restartUnitsOf,
	rootRunsOf,
	ServiceRestartArgs,
} from "./ops.js";

describe("what a stop of the host does with a job", () => {
	test("is said for every kind, and for no other", () => {
		expect(Object.keys(HOST_STOP_EFFECT).sort()).toEqual(
			[...JobKind.options].sort(),
		);
	});

	test("no restore, move or deletion is ever cut", () => {
		const cut = JobKind.options.filter((k) => HOST_STOP_EFFECT[k] === "cut");
		expect(
			cut.filter((k) =>
				/restore|move|delete|remove|erase|prune|attach|deploy|apply|undo|close|archive|tidy/.test(
					k,
				),
			),
		).toEqual([]);
	});

	test("a backup is ended properly first and forbids nothing", () => {
		for (const kind of JobKind.options.filter((k) => /\.backup$/.test(k)))
			expect(HOST_STOP_EFFECT[kind], kind).toBe("stop-first");
	});

	test("a kind this release does not know is not cut", () => {
		expect(hostStopEffect("something.new")).toBe("forbid");
		expect(hostStopEffect("constructor")).toBe("forbid");
	});

	test("a list is told apart, in its order", () => {
		const jobs = [
			{ kind: "disk.scan", id: 1 },
			{ kind: "vm.restore", id: 2 },
			{ kind: "vm.backup", id: 3 },
			{ kind: "stack.deploy", id: 4 },
		];
		const said = hostStopOf(jobs);
		expect(said.forbid.map((j) => j.id)).toEqual([2, 4]);
		expect(said.stopFirst.map((j) => j.id)).toEqual([3]);
		expect(said.cut.map((j) => j.id)).toEqual([1]);
	});

	test("auto-update waits for what it would have to cancel, not for itself", () => {
		expect(holdsAutomaticRestart("vm.restore")).toBe(true);
		expect(holdsAutomaticRestart("volume.backup")).toBe(true);
		for (const unit of ["apt-daily.service", "apt-daily-upgrade.service"])
			expect(ROOT_RUN_RULES).toContainEqual(
				expect.objectContaining({ unit, scope: "host" }),
			);
		// cut by a restart that is asked for, but not worth it for one that can wait
		expect(holdsAutomaticRestart("image.pull")).toBe(true);
		expect(holdsAutomaticRestart("image.update")).toBe(true);
		expect(holdsAutomaticRestart("autoupdate.run")).toBe(false);
		expect(holdsAutomaticRestart("disk.scan")).toBe(false);
	});
});

describe("the services", () => {
	test("each has its own id and names whole units", () => {
		const ids = OPS_SERVICES.map((row) => row.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const row of OPS_SERVICES)
			for (const unit of row.units)
				expect(unit).toMatch(/^[a-z][a-z0-9-]*\.(service|socket)$/);
	});

	test("the helper restarts these, by role, and nothing else", () => {
		const restartable = (role: "panel" | "worker") =>
			HelperServiceId.options.filter((id) => restartUnitsOf(id, role));
		expect(restartable("panel")).toEqual([
			"helper",
			"caddy",
			"dns-lan",
			"dns-ts",
			"tailscaled",
			"files",
			"drop",
			"signin-public",
			"memory",
		]);
		expect(restartable("worker")).toEqual(["helper", "tailscaled"]);
		expect(HelperServiceId.options).toEqual(restartable("panel"));
	});

	test("every row of a role is the registry's", () => {
		expect(opsServicesOf("worker").map((row) => row.id)).toEqual([
			"helper",
			"tailscaled",
			"link",
			"docker",
			"libvirt",
			"docker-firewall",
		]);
	});

	test("a restart takes an id, never a unit or more", () => {
		expect(ServiceRestartArgs.safeParse({ service: "caddy" }).success).toBe(
			true,
		);
		for (const bad of [
			{},
			{ service: "neo" },
			{ service: "cloudflared" },
			{ service: "docker" },
			{ service: "neo-caddy.service" },
			{ service: "caddy", unit: "ssh.service" },
			{ service: ["caddy"] },
			{ service: "caddy", verb: "stop" },
		])
			expect(
				ServiceRestartArgs.safeParse(bad).success,
				JSON.stringify(bad),
			).toBe(false);
	});
});

const show = (states: Record<string, [string, string]>): string =>
	[
		...ROOT_RUN_RULES.filter((r) => !r.unit.endsWith("*")).map((r) => r.unit),
		...Object.keys(states).filter(
			(u) => !ROOT_RUN_RULES.some((r) => r.unit === u),
		),
	]
		.map((unit) => {
			const [active, sub] = states[unit] ?? ["inactive", "dead"];
			return `Id=${unit}\nActiveState=${active}\nSubState=${sub}`;
		})
		.join("\n\n");

describe("what of root runs", () => {
	test("nothing", () => {
		expect(rootRunsOf(show({}))).toEqual([]);
	});

	const examples: Record<string, string> = {
		"neod-rename-*": "neod-rename-0a1b2c.service",
		"neod-restart-*": "neod-restart-0a1b2c.timer",
		"neo-drive-*": "neo-drive-0123456789-abc-1.service",
		"neo-erase-*": "neo-erase-0123456789-abc-1.service",
		"neo-docker-store-*": "neo-docker-store-switch-0123456789-abc-1.service",
		"neo-preboot-refresh-*": "neo-preboot-refresh-0a1b2c3d.service",
	};
	test.each(ROOT_RUN_RULES.map((r) => r.unit))("%s", (rule) => {
		const unit = examples[rule] ?? rule;
		expect(unit.endsWith("*")).toBe(false);
		for (const state of [
			["active", "running"],
			["active", "waiting"],
			["activating", "start"],
			["deactivating", "stop-sigterm"],
			["reloading", "reload"],
			["something-new", ""],
		] as [string, string][])
			expect(rootRunsOf(show({ [unit]: state }))?.map((r) => r.unit)).toEqual([
				unit,
			]);
		// the apt units stay `active (exited)` after a run
		expect(rootRunsOf(show({ [unit]: ["active", "exited"] }))).toEqual([]);
		expect(rootRunsOf(show({ [unit]: ["failed", "failed"] }))).toEqual([]);
	});

	test("what stays up on purpose, or only reads, is no run", () => {
		for (const unit of [
			"neo-data-disk-open@disk1.service",
			"srv-disks-disk1.mount",
			"neo-preboot-grubenv-0a1b2c3d.service",
			"neo-preboot-refresh.timer",
			"neo-preboot-refresh.path",
			"neo-docker-store.service",
			"neo-smart-0123456789-abc-1.service",
			"neo-job-abcdef012345.service",
		])
			expect(rootRunsOf(show({ [unit]: ["active", "running"] }))).toEqual([]);
	});

	test("an answer that is none is not 'nothing runs'", () => {
		expect(rootRunsOf("")).toBeNull();
		const whole = show({});
		expect(rootRunsOf(whole.split("\n\n").slice(1).join("\n\n"))).toBeNull();
		expect(rootRunsOf(whole.replace(/ActiveState=inactive\n/, ""))).toBeNull();
	});

	test("blocks are read by their id", () => {
		expect(
			parseUnitBlocks("Id=a.service\nX=1=2\n\nId=b.service\nX=\n"),
		).toEqual(
			new Map([
				["a.service", { Id: "a.service", X: "1=2" }],
				["b.service", { Id: "b.service", X: "" }],
			]),
		);
	});
});

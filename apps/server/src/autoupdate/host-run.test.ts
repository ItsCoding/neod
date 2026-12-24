import { randomUUID } from "node:crypto";
import { createMockHelperHandle } from "@neo/host";
import type { Machine } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { JobContext } from "../jobs/service.js";
import { AptService } from "../updates/apt/service.js";
import { AutoUpdateService } from "./service.js";
import { AutoUpdateStore } from "./store.js";
import { registerHost } from "./wiring.js";

// The host run end to end on the mock host: the real AptService over the mock helper, the real pipeline and the real
// service and store. Only the machines and the clock are replaced.

const opened: Array<{ $client: { close(): void } }> = [];
const services: Array<{ stop(): void }> = [];
afterEach(() => {
	// the apt service polls its runs on a timer: stop it before the database goes
	for (const s of services.splice(0)) s.stop();
	for (const db of opened.splice(0)) db.$client.close();
});

function setup(
	o: {
		rebootRequired?: boolean;
		machines?: string[];
		/** The kinds of the jobs that are running. */
		activeJobs?: string[];
		/** A machine takes this long to shut down (the default: it is off at once). */
		slowStopMs?: number;
		kernelNotStarted?: boolean;
		bootUnreadable?: boolean;
	} = {},
) {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	const clock = {
		offset: 0,
		get t(): number {
			return Date.now() + this.offset;
		},
		set t(v: number) {
			this.offset += v - this.t;
		},
	};
	const helper = createMockHelperHandle({
		now: () => clock.t,
		apt: { runMs: 15 },
	});
	const apt = new AptService({
		db,
		helper,
		clock: () => clock.t,
		files: {
			rebootRequired: () => ({
				required: o.rebootRequired ?? false,
				packages: [],
			}),
			securityState: () => ({ enabled: false, byNeo: false }),
			listsChangedAt: () => null,
			unattendedInstalled: () => false,
			unattendedLog: () => null,
			kernelRelease: () => helper.apt.kernelRelease(),
			// a newer kernel that was there before this start and does not run
			newerKernel: () =>
				o.kernelNotStarted
					? {
							running: "6.12.38+deb13-amd64",
							newest: "6.12.43+deb13-amd64",
							installedAt: 1,
							complete: true,
						}
					: o.bootUnreadable
						? "unreadable"
						: null,
		},
		onError: () => {},
		waitPollMs: 5,
		uptimeSeconds: () => 0,
	});
	services.push(apt);
	const store = new AutoUpdateStore(db, () => clock.t);
	// the row of the run's job (`job000000001`) as the job service shows it; a cancel flips it at once
	const jobRow: { value: { state: "running" | "cancelled" } | null } = {
		value: null,
	};
	const jobStarts: number[] = [];
	const service = new AutoUpdateService({
		store,
		jobs: {
			start: async () => {
				jobStarts.push(1);
				return { id: "job000000002" };
			},
			get: (id: string) => (id === "job000000001" ? jobRow.value : null),
		},
		clock: () => clock.t,
		zone: () => "UTC",
		inventory: async () => [],
		audit: () => {},
		onError: () => {},
	});
	const power: string[] = [];
	const running = new Set(o.machines ?? []);
	registerHost(
		{
			db,
			clock: () => clock.t,
			updates: { apt },
			helper,
			jobs: {
				list: () => (o.activeJobs ?? []).map((kind) => ({ kind })),
			},
			machines: {
				list: () =>
					[...running].map((name) => ({ name, state: "running" })) as Machine[],
				power: async (name: string, action: string) => {
					power.push(`${action} ${name}`);
					if (action === "start") running.add(name);
					else if (action === "shutdown" && o.slowStopMs !== undefined)
						setTimeout(() => running.delete(name), o.slowStopMs);
					else running.delete(name);
				},
			},
			dbCopyDir: undefined,
			onError: () => {},
		} as never,
		store,
		service,
	);
	const item = store.upsertItem("host", "host", "Host");
	return {
		db,
		clock,
		helper,
		apt,
		store,
		service,
		power,
		item,
		jobRow,
		jobStarts,
	};
}

type Rig = ReturnType<typeof setup>;

function ctx(signal: AbortSignal): JobContext<unknown> {
	return {
		id: "job000000001",
		params: {},
		host: {},
		signal,
		progress: () => {},
		step: () => {},
		log: () => {},
	} as unknown as JobContext<unknown>;
}

async function runOnce(t: Rig, signal = new AbortController().signal) {
	const runId = randomUUID();
	t.store.startRun(t.item.id, runId, null);
	const result = await t.service.execute(t.item.id, runId, ctx(signal));
	return { runId, result, row: t.store.run(runId) };
}

describe("a host run on the mock host", () => {
	test("security scope: installs the security package that needs nothing, holds the one that restarts a service, and keeps a safety bundle", async () => {
		const t = setup();
		t.store.setOverrides(t.item.id, { mode: "auto" });
		const { result, row } = await runOnce(t);
		expect(result.summary).toBe(
			"1 update installed (1 update outside the scope), 1 service waits for a restart",
		);
		expect(result.outcome).toBe("updated");
		expect(row?.outcome).toBe("updated");
		// libssl3t64 is a security update; openssh-server restarts a service (held); base-files is not a security update
		expect(t.helper.apt.installedLists()).toEqual([["libssl3t64"]]);
		expect(row?.held.map((h) => [h.what, h.reason])).toEqual([
			["openssh-server", "restart"],
			// the security kernel waits for a permission to reboot
			["linux-image-amd64", "reboot"],
			// the new libssl makes needrestart list nginx, and restarts are not allowed
			["Services", "restart"],
		]);
		expect(row?.safety).toMatchObject({ kind: "host-bundle" });
		expect(t.helper.apt.bundles()).toHaveLength(1);
		expect(row?.steps.map((s) => [s.name, s.state])).toEqual([
			["Check", "done"],
			["Bundle", "done"],
			["Install", "done"],
			["Services", "done"],
		]);
		expect(t.helper.apt.starts()).toEqual([
			"check",
			"upgrade-list",
			"needrestart",
			"check",
		]);
	});

	test("with restarts allowed the service is restarted", async () => {
		const t = setup();
		t.store.setOverrides(t.item.id, { mode: "auto", allowRestart: true });
		const { row } = await runOnce(t);
		expect(row?.outcome).toBe("updated");
		expect(t.helper.apt.installedLists()).toEqual([
			["libssl3t64", "openssh-server"],
		]);
		expect(t.helper.apt.restartedServices()).toEqual(["nginx.service"]);
		// restarting services is not restarting the host: the kernel still waits
		expect(row?.held.map((h) => [h.what, h.reason])).toEqual([
			["linux-image-amd64", "reboot"],
		]);
	});

	test("C-1: a service that needrestart does not restart by itself is listed again after the restart and held; the summary says so", async () => {
		const t = setup();
		t.helper.apt.setServices(["dbus.service"]);
		t.store.setOverrides(t.item.id, { mode: "auto", allowRestart: true });
		const { result, row } = await runOnce(t);
		expect(t.helper.apt.restartedServices()).toEqual(["nginx.service"]);
		expect(result.outcome).toBe("updated");
		expect(result.summary).toMatch(/1 service restarted/);
		expect(result.summary).toMatch(/1 service still waits for a restart/);
		expect(row?.held).toEqual([
			expect.objectContaining({ what: "linux-image-amd64", reason: "reboot" }),
			expect.objectContaining({
				what: "Services",
				reason: "restart",
				detail: expect.stringContaining(
					"needrestart does not restart these by itself: dbus.service",
				),
			}),
		]);
		expect(
			t.helper.apt.starts().filter((u) => u === "needrestart"),
		).toHaveLength(2);
	});

	test("a bundle for every run; the newest five stay", async () => {
		const t = setup();
		t.store.setOverrides(t.item.id, { mode: "auto" });
		for (let i = 0; i < 7; i += 1) {
			await runOnce(t);
			t.clock.t += 60_000;
		}
		expect(t.helper.apt.bundles()).toHaveLength(5);
	});

	test("a reboot that is needed and not allowed is a waiting reboot", async () => {
		const t = setup({ rebootRequired: true });
		t.store.setOverrides(t.item.id, { mode: "auto" });
		const { row } = await runOnce(t);
		expect(row).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(t.helper.apt.rebootCalls()).toBe(0);
	});

	test("a reboot that is allowed stops the machines, reboots, and leaves the run open; the next start settles it as updated", async () => {
		const t = setup({
			rebootRequired: true,
			machines: ["haos", "dev-debian-01"],
		});
		t.store.setOverrides(t.item.id, {
			mode: "auto",
			allowReboot: true,
			allowRestart: true,
		});
		const abort = new AbortController();
		// neo is stopped by the reboot: its jobs are aborted shortly after the helper took the reboot
		const stopper = setInterval(() => {
			if (t.helper.apt.rebootCalls() > 0) abort.abort();
		}, 5);
		const { runId, result, row } = await runOnce(t, abort.signal);
		clearInterval(stopper);
		expect(result.leaveOpen).toBe(true);
		expect(t.power.sort()).toEqual(["shutdown dev-debian-01", "shutdown haos"]);
		expect(t.helper.apt.rebootCalls()).toBe(1);
		expect(row?.outcome).toBeNull();
		expect(row?.steps.at(-1)).toMatchObject({
			name: "Reboot",
			state: "running",
		});
		expect(t.store.openRuns().map((r) => r.id)).toEqual([runId]);
		const audited = t.db.$client
			.prepare(
				"select action from audit where action = 'autoupdate.host.reboot'",
			)
			.all();
		// the audit goes to the audit table through the wiring
		expect(audited).toHaveLength(1);

		// neo starts again after the boot: the host came up after the Reboot step began
		t.clock.t += 120_000;
		await t.service.start();
		t.service.stop();
		const settled = t.store.run(runId);
		expect(settled).toMatchObject({ outcome: "updated" });
		expect(settled?.steps.at(-1)).toMatchObject({
			name: "Reboot",
			state: "done",
			detail: "The host restarted and runs kernel 6.12.43+deb13-amd64",
		});
	});

	test.each([
		["a newer kernel the last start did not use", { kernelNotStarted: true }],
		["a /boot that cannot be read", { bootUnreadable: true }],
	])(
		"%s: no machine is stopped and nothing reboots, although a reboot is wanted and allowed",
		async (_label, o) => {
			const t = setup({ rebootRequired: true, machines: ["haos"], ...o });
			t.store.setOverrides(t.item.id, { mode: "auto", allowReboot: true });
			const { result, row } = await runOnce(t);
			expect(result).toMatchObject({ outcome: "updated", level: "warn" });
			expect(row?.rebootWaiting).toBe(false);
			expect(t.power).toEqual([]);
			expect(t.helper.apt.rebootCalls()).toBe(0);
			expect(row?.held.map((h) => h.what)).toContain("Kernel");
			expect(t.helper.apt.installedLists()).toHaveLength(1);
		},
	);

	test("I-H2/M-H3: a running backup or restore blocks the reboot before any machine is stopped", async () => {
		for (const kind of ["vm.backup", "volume.backup", "image.build"]) {
			const t = setup({
				rebootRequired: true,
				machines: ["haos"],
				activeJobs: ["autoupdate.run", kind],
			});
			t.store.setOverrides(t.item.id, { mode: "auto", allowReboot: true });
			const { result, row } = await runOnce(t);
			expect(result, kind).toMatchObject({
				outcome: "updated",
				rebootWaiting: true,
			});
			expect(t.power, kind).toEqual([]);
			expect(t.helper.apt.rebootCalls(), kind).toBe(0);
			expect(row?.held.map((h) => h.what)).toContain("Reboot");
		}
	});

	test("I-H2: the reboot of the mock helper is refused while an apt run goes: the machines come back", async () => {
		const t = setup({ rebootRequired: true, machines: ["haos"] });
		t.store.setOverrides(t.item.id, { mode: "auto", allowReboot: true });
		// the pre-check sees no run; one starts right after (the recheck is best effort)
		(t.apt as unknown as { reboot: () => Promise<void> }).reboot = async () => {
			throw new Error("An update run is in progress; wait for it to end");
		};
		const { result } = await runOnce(t);
		expect(result).toMatchObject({ outcome: "failed" });
		expect(t.power).toEqual(["shutdown haos", "start haos"]);
		expect(result.summary).toMatch(/started again: haos/);
	});

	test("I-N1/I-N2: a cancel during Stop machines: nothing is forced off, no reboot, a tick in between neither settles the run nor starts another, and the run is closed once with the truth", async () => {
		const t = setup({
			rebootRequired: true,
			machines: ["haos"],
			slowStopMs: 60,
		});
		t.store.setOverrides(t.item.id, { mode: "auto", allowReboot: true });
		const runId = randomUUID();
		t.store.startRun(t.item.id, runId, "job000000001");
		t.jobRow.value = { state: "running" };
		const finishes = vi.spyOn(t.store, "finishRun");
		const abort = new AbortController();
		const done = t.service.execute(t.item.id, runId, ctx(abort.signal));
		await vi.waitFor(() => expect(t.power).toContain("shutdown haos"));
		// the owner cancels: the job row flips at once, the pipeline goes on
		abort.abort();
		t.jobRow.value = { state: "cancelled" };
		t.clock.t += 120_000;
		await t.service.tick();
		expect(finishes).not.toHaveBeenCalled();
		expect(t.store.run(runId)?.outcome).toBeNull();
		expect(t.jobStarts).toEqual([]);
		const result = await done;
		expect(finishes).toHaveBeenCalledTimes(1);
		expect(t.power).toEqual(["shutdown haos", "start haos"]);
		expect(t.helper.apt.rebootCalls()).toBe(0);
		expect(result).toMatchObject({ outcome: "updated", rebootWaiting: true });
		expect(t.store.run(runId)).toMatchObject({
			outcome: "updated",
			rebootWaiting: true,
		});
		expect(t.store.run(runId)?.summary).toMatch(/cancelled before the reboot/i);
		expect(t.store.run(runId)?.summary).toMatch(/started again: haos/);
		expect(t.store.openRuns()).toEqual([]);
	}, 15_000);

	test("an open run whose host did not reboot is failed at the next start, and the machines it stopped run again", async () => {
		const t = setup({ rebootRequired: true, machines: ["haos"] });
		t.store.setOverrides(t.item.id, { mode: "auto", allowReboot: true });
		const abort = new AbortController();
		const stopper = setInterval(() => {
			if (t.helper.apt.rebootCalls() > 0) abort.abort();
		}, 5);
		const { runId } = await runOnce(t, abort.signal);
		clearInterval(stopper);
		expect(t.power).toEqual(["shutdown haos"]);
		// the host has been up since long before the step began
		(
			t.apt as unknown as { o: { uptimeSeconds: () => number } }
		).o.uptimeSeconds = () => 10 * 86_400;
		t.clock.t += 120_000;
		await t.service.start();
		t.service.stop();
		const settled = t.store.run(runId);
		expect(settled).toMatchObject({ outcome: "failed", level: "warn" });
		expect(settled?.summary).toMatch(/started again: haos/);
		expect(t.power).toEqual(["shutdown haos", "start haos"]);
	});
});

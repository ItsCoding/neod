import { createMockHelperHandle, MOCK_APT_CHECK_LOG } from "@neo/host";
import { AptRun, AptRunDetail } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { aptRun } from "../../db/schema.js";
import type { AptFiles } from "./files.js";
import { AptService } from "./service.js";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

function rig(
	over: {
		files?: Partial<AptFiles>;
		onUpgraded?: () => void;
		guard?: () => Promise<string | null>;
		notes?: () => Promise<string[]>;
		startBlocked?: () => string | null;
	} = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const helper = createMockHelperHandle({
		now: () => clock.t,
		apt: { manual: true },
	});
	const errors: string[] = [];
	const files: AptFiles = {
		rebootRequired: () => ({ required: false, packages: [] }),
		securityState: () => ({ enabled: false, byNeo: false }),
		listsChangedAt: () => null,
		unattendedInstalled: () => false,
		unattendedLog: () => null,
		...over.files,
	};
	let n = 0;
	const make = (h = helper) =>
		new AptService({
			db,
			helper: h,
			clock: () => clock.t,
			files,
			...(over.guard ? { rebootGuard: over.guard } : {}),
			...(over.notes ? { rebootNotes: over.notes } : {}),
			onError: (what) => errors.push(what),
			...(over.onUpgraded ? { onUpgraded: over.onUpgraded } : {}),
			...(over.startBlocked ? { startBlocked: over.startBlocked } : {}),
			newId: () => `run${++n}`,
			pollMs: 60_000,
			waitPollMs: 5,
			uptimeSeconds: () => 3600,
		});
	const apt = make();
	return { db, clock, helper, apt, errors, make, files };
}
type Rig = ReturnType<typeof rig>;

const open: Rig[] = [];
const mk = (over?: Parameters<typeof rig>[0]) => {
	const r = rig(over);
	open.push(r);
	return r;
};
afterEach(() => {
	for (const r of open.splice(0)) {
		r.apt.stop();
		r.db.$client.close();
	}
});

/** A check that ran and found the three packages of the fixture. */
async function checked(r: Rig) {
	await r.apt.check("owner");
	r.helper.apt.finish("check", true);
	await r.apt.sync();
	r.clock.t += 60_000;
}

describe("check", () => {
	test("starts the unit, then reads the list when the unit ended", async () => {
		const r = mk();
		const run = await r.apt.check("owner");
		expect(run).toMatchObject({
			kind: "check",
			state: "running",
			actor: "owner",
		});
		expect((await r.apt.status()).running).toMatchObject({
			id: run.id,
			kind: "check",
		});
		r.clock.t += 5000;
		r.helper.apt.finish("check", true);
		const status = await r.apt.status();
		expect(status.running).toBeNull();
		expect(status.lastCheck?.packages.map((p) => p.name)).toEqual([
			"libssl3t64",
			"openssh-server",
			"base-files",
		]);
		expect(status.lastCheck?.checkedAt).toBe(T0 + 5000);
		const [row] = r.apt.runs();
		expect(row).toMatchObject({
			state: "succeeded",
			summary: "4 updates found (3 security)",
			exitStatus: 0,
		});
		expect((await r.apt.run(run.id)).log).toContain("== simulate ==");
	});

	test("a second check while one runs, or within half a minute of the last, is refused", async () => {
		const r = mk();
		await r.apt.check("owner");
		await expect(r.apt.check("owner")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		r.helper.apt.finish("check", true);
		await r.apt.sync();
		r.clock.t += 10_000;
		await expect(r.apt.check("owner")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		r.clock.t += 21_000;
		await expect(r.apt.check("owner")).resolves.toMatchObject({
			state: "running",
		});
	});

	test("two checks at the same moment: one starts, the other is refused", async () => {
		const r = mk();
		const results = await Promise.allSettled([
			r.apt.check("a"),
			r.apt.check("b"),
		]);
		expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
		expect(r.helper.apt.starts()).toEqual(["check"]);
	});

	test("a failed check is recorded with the apt error, and the earlier list stays", async () => {
		const r = mk();
		await checked(r);
		await r.apt.check("owner");
		r.helper.apt.finish(
			"check",
			false,
			"Err:1 http://deb.debian.org trixie InRelease\nE: Failed to fetch http://deb.debian.org/debian/dists/trixie/InRelease\n",
		);
		const status = await r.apt.status();
		expect(status.lastCheck?.packages).toHaveLength(3);
		expect(status.lastCheckError).toMatch(/Failed to fetch/);
		expect(r.apt.runs()[0]).toMatchObject({ state: "failed", exitStatus: 100 });
	});

	test("a log that ends before its end marker is a failed check, never 'up to date'", async () => {
		const r = mk();
		await r.apt.check("owner");
		r.helper.apt.finish(
			"check",
			true,
			"== update ==\nHit:1 x\n== simulate ==\n",
		);
		const status = await r.apt.status();
		expect(status.lastCheck).toBeNull();
		expect(status.lastCheckError).toMatch(/did not finish/);
	});

	test("the list of an old check is still shown, with its time", async () => {
		const r = mk();
		await checked(r);
		r.clock.t += 30 * HOUR;
		expect((await r.apt.status()).lastCheck?.checkedAt).toBe(T0);
	});
});

describe("upgrade", () => {
	test("needs a recent check", async () => {
		const r = mk();
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).rejects.toThrow(/Check for updates first/);
		await checked(r);
		r.clock.t += 2 * HOUR;
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).rejects.toThrow(/Check for updates first/);
		expect(r.helper.apt.starts()).toEqual(["check"]);
	});

	test("is held back while a hardware check runs on the box, and looking for updates is not", async () => {
		let reason: string | null =
			"busy: a hardware check is running on this server";
		const r = mk({ startBlocked: () => reason });
		await checked(r);
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).rejects.toMatchObject({ code: "CONFLICT", message: reason });
		expect(r.helper.apt.starts()).toEqual(["check"]);
		reason = null;
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).resolves.toMatchObject({ state: "running" });
	});

	test("a check up to an hour old is enough", async () => {
		const r = mk();
		await checked(r);
		r.clock.t += 50 * 60_000;
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).resolves.toMatchObject({ state: "running" });
	});

	test("refuses when apt refreshed its package lists after the check: the acknowledgement was asked for another list", async () => {
		let changedAt: number | null = null;
		const r = mk({ files: { listsChangedAt: () => changedAt } });
		await checked(r);
		const at = (await r.apt.status()).lastCheck?.checkedAt ?? 0;
		changedAt = at + 60_000;
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).rejects.toThrow(/package lists changed since the check; check again/);
		expect(r.helper.apt.starts()).toEqual(["check"]);
		// the lists as the check left them (a little older than the end of the check) are fine
		changedAt = at - 1_000;
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).resolves.toMatchObject({ state: "running" });
	});

	test("nothing to upgrade is refused", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			"== update ==\n== simulate ==\n== uris ==\n== end ==\n",
		);
		await checked(r);
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: true }),
		).rejects.toThrow(/nothing to upgrade/);
	});

	test("packages that restart workloads need the acknowledgement, and the refusal names them", async () => {
		const r = mk();
		await checked(r);
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: false }),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("openssh-server"),
		});
		expect(r.helper.apt.starts()).toEqual(["check"]);
		const run = await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		expect(run).toMatchObject({ kind: "upgrade", state: "running" });
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade"]);
	});

	test("a list without workload packages needs no acknowledgement", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			"== update ==\n== simulate ==\nInst base-files [13.8] (13.9 Debian:13/stable [amd64])\n== uris ==\n== end ==\n",
		);
		await checked(r);
		await expect(
			r.apt.upgrade("o", { acknowledgeWorkloads: false }),
		).resolves.toMatchObject({ state: "running" });
	});

	test("while an upgrade runs nothing else starts; when it ends the summary, the reboot flag and a new check follow", async () => {
		const r = mk();
		await checked(r);
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		await expect(r.apt.setSecurityUpdates("o", true)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(r.apt.reboot()).rejects.toMatchObject({ code: "CONFLICT" });
		r.clock.t += 40_000;
		r.helper.apt.finish("upgrade", true);
		await r.apt.sync();
		const upgrade = r.apt.runs().find((x) => x.kind === "upgrade");
		expect(upgrade).toMatchObject({
			state: "succeeded",
			summary: "3 packages upgraded",
		});
		// the list is looked at again after an upgrade
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade", "check"]);
	});

	test("a failed upgrade says why and starts no check", async () => {
		const r = mk();
		await checked(r);
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		r.helper.apt.finish(
			"upgrade",
			false,
			"dpkg: error processing package openssh-server (--configure):\nE: Sub-process /usr/bin/dpkg returned an error code (1)\n",
		);
		await r.apt.sync();
		const upgrade = r.apt.runs().find((x) => x.kind === "upgrade");
		expect(upgrade?.state).toBe("failed");
		expect(upgrade?.summary).toMatch(/dpkg returned an error|dpkg: error/);
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade"]);
	});
});

describe("restarts of neod", () => {
	test("a run that was going keeps being watched, and settles when its unit ends", async () => {
		const r = mk();
		await checked(r);
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		r.apt.stop();
		const again = r.make();
		await again.start();
		expect((await again.status()).running).toMatchObject({ kind: "upgrade" });
		r.helper.apt.finish("upgrade", true);
		await again.sync();
		// the follow-up check of an upgrade is what runs now
		expect((await again.status()).running).toMatchObject({ kind: "check" });
		expect(again.runs().find((x) => x.kind === "upgrade")?.state).toBe(
			"succeeded",
		);
		again.stop();
	});

	test("a run whose unit is gone (the host rebooted) is interrupted, not left running", async () => {
		const r = mk();
		await r.apt.check("owner");
		r.apt.stop();
		const fresh = createMockHelperHandle({
			now: () => r.clock.t,
			apt: { manual: true },
		});
		const again = r.make(fresh);
		await again.start();
		expect(again.runs()[0]).toMatchObject({ state: "interrupted" });
		expect((await again.status()).running).toBeNull();
		again.stop();
	});

	test("a unit that was started again by something else is not taken for this run", async () => {
		const r = mk();
		await r.apt.check("owner");
		r.helper.apt.finish("check", true);
		// the unit is restarted behind neo's back: another invocation
		r.helper.apt.forceRunning("check");
		await r.apt.sync();
		expect(r.apt.runs()[0]?.state).toBe("interrupted");
	});
});

describe("security updates, reboot, history, attention", () => {
	test("switching automatic security updates on and off are runs of their own", async () => {
		const r = mk();
		const on = await r.apt.setSecurityUpdates("owner", true);
		expect(on.kind).toBe("security-on");
		r.helper.apt.finish("security-on", true);
		await r.apt.sync();
		expect(r.apt.runs()[0]).toMatchObject({
			state: "succeeded",
			summary: "Automatic security updates are on",
		});
		r.clock.t += 6000;
		await r.apt.setSecurityUpdates("owner", false);
		r.helper.apt.finish("security-off", true);
		await r.apt.sync();
		expect(r.apt.runs()[0]?.summary).toBe("Automatic security updates are off");
	});

	test("a preboot host with an incomplete unlock environment is not rebooted: the helper is not even asked", async () => {
		const why =
			"The unlock environment is incomplete: rebooting now would need a keyboard at the box. Run sudo neo-preboot refresh --now";
		let held: string | null = why;
		const r = mk({ guard: async () => held });
		await expect(r.apt.reboot()).rejects.toMatchObject({
			code: "CONFLICT",
			message: why,
		});
		expect(r.helper.apt.rebootCalls()).toBe(0);
		held = null;
		await r.apt.reboot();
		expect(r.helper.apt.rebootCalls()).toBe(1);
	});

	test("the reboot dialog gets the notes of a preboot host, and nothing extra otherwise", async () => {
		const plain = mk();
		expect(await plain.apt.rebootImpact()).toEqual({
			machines: [],
			containers: 0,
		});
		const pre = mk({
			notes: async () => ["After the reboot the system waits for the password"],
		});
		expect(await pre.apt.rebootImpact()).toEqual({
			machines: [],
			containers: 0,
			notes: ["After the reboot the system waits for the password"],
		});
	});

	test("reboot is one helper call, refused while apt runs", async () => {
		const r = mk();
		await r.apt.reboot();
		expect(r.helper.apt.rebootCalls()).toBe(1);
		await r.apt.check("o");
		await expect(r.apt.reboot()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.helper.apt.rebootCalls()).toBe(1);
	});

	test("status reads the files: reboot flag, the toggle, the last unattended run", async () => {
		const r = mk({
			files: {
				rebootRequired: () => ({
					required: true,
					packages: ["linux-image-6.12.43-amd64"],
				}),
				securityState: () => ({ enabled: true, byNeo: false }),
				unattendedInstalled: () => true,
				unattendedLog: () =>
					"2026-11-15 06:25:04,123 INFO Starting unattended upgrades script\n2026-11-15 06:25:05,000 INFO Allowed origins are: o=Debian,n=trixie-security\n2026-11-15 06:25:09,100 INFO All upgrades installed\n",
			},
		});
		const status = await r.apt.status();
		expect(status.reboot).toEqual({
			required: true,
			packages: ["linux-image-6.12.43-amd64"],
		});
		expect(status.securityUpdates.enabled).toBe(true);
		// the package turned it on by itself: the page says so
		expect(status.securityUpdates.byNeo).toBe(false);
		expect(status.securityUpdates.lastRun?.lines).toHaveLength(3);
		expect(status.securityUpdates.lastRun?.at).toBe(
			Date.parse("2026-11-15T06:25:04"),
		);
	});

	test("a helper that does not answer is `available: false` and nothing throws", async () => {
		const r = mk();
		const down = createMockHelperHandle({ running: false });
		const svc = r.make(down);
		expect(await svc.status()).toMatchObject({
			available: false,
			running: null,
		});
		await expect(svc.check("o")).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(svc.runs()).toEqual([]);
	});

	test("the history keeps the last 200 runs", async () => {
		const r = mk();
		for (let i = 0; i < 205; i++)
			r.db
				.insert(aptRun)
				.values({
					id: `old${i}`,
					kind: "check",
					state: "succeeded",
					startedAt: i + 1,
				})
				.run();
		await r.apt.check("owner");
		expect(r.db.select().from(aptRun).all()).toHaveLength(200);
		expect(r.apt.runs(500)).toHaveLength(200);
		expect(r.apt.runs()[0]?.state).toBe("running");
	});

	test("the log of a run that ended is stored in its row", async () => {
		const r = mk();
		const run = await r.apt.check("o");
		r.helper.apt.finish(
			"check",
			true,
			"== update ==\nlive\n== simulate ==\n== end ==\n",
		);
		await r.apt.sync();
		expect((await r.apt.run(run.id)).log).toContain("live");
		r.helper.apt.finish("check", true, "changed later");
		expect((await r.apt.run(run.id)).log).toContain("live");
	});

	test("an unknown run is NOT_FOUND", async () => {
		const r = mk();
		await expect(r.apt.run("nope")).rejects.toThrow(/No such run/);
	});

	test("Home hears about a waiting reboot and about security updates, only while the check is recent", async () => {
		const r = mk({
			files: {
				rebootRequired: () => ({
					required: true,
					packages: ["linux-image-6.12.43-amd64"],
				}),
			},
		});
		await checked(r);
		expect(r.apt.attention().map((i) => i.id)).toEqual([
			"apt-reboot-required",
			"apt-security-updates",
		]);
		expect(r.apt.attention()[1]?.title).toBe(
			"2 security updates waiting · a security kernel waits",
		);
		// the switch is gone: the text points to Maintenance, where auto-update lives
		expect(r.apt.attention()[1]?.detail).toBe(
			"Install them in Maintenance, or let auto-update install them (Maintenance > Auto-update). Auto-update installs a security kernel only when the host is set to update by itself and may reboot; otherwise sudo apt upgrade installs it, and it runs after the next reboot.",
		);
		expect(r.apt.attention()[1]?.href).toBe("/maintenance");
		r.clock.t += 8 * 24 * HOUR;
		expect(r.apt.attention().map((i) => i.id)).toEqual(["apt-reboot-required"]);
	});

	test("waiting() is null before a check and the package count after one", async () => {
		const r = mk();
		expect(r.apt.waiting()).toBeNull();
		await checked(r);
		// the three listed packages and the security kernel, which `upgrade` keeps back
		expect(r.apt.waiting()).toBe(4);
	});

	test("the fixture is what the parser tests use", () => {
		expect(MOCK_APT_CHECK_LOG).toContain("== end ==");
	});
});

describe("the hook after an upgrade", () => {
	test("is called once when an upgrade succeeded, and not when it failed", async () => {
		let calls = 0;
		const r = mk({
			onUpgraded: () => {
				calls += 1;
			},
		});
		await checked(r);
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		r.helper.apt.finish("upgrade", false, "E: broke\n");
		await r.apt.sync();
		expect(calls).toBe(0);
		r.clock.t += 60_000;
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		r.helper.apt.finish("upgrade", true);
		await r.apt.sync();
		expect(calls).toBe(1);
	});

	test("a hook that throws is reported and the check after the upgrade still starts", async () => {
		const r = mk({
			onUpgraded: () => {
				throw new Error("hook bug");
			},
		});
		await checked(r);
		await r.apt.upgrade("o", { acknowledgeWorkloads: true });
		r.helper.apt.finish("upgrade", true);
		await r.apt.sync();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(r.errors).toContain("the hook after an upgrade");
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade", "check"]);
	});
});

// ---- what auto-update needs of the host (host pipeline) ----

/** Lets the service start its wait loop, then ends the unit the way the host would. */
const later = (fn: () => void, ms = 20) => setTimeout(fn, ms);

describe("checkAndWait", () => {
	test("starts a check, waits until its unit settles and answers the parsed list", async () => {
		const r = mk();
		later(() => r.helper.apt.finish("check", true));
		const out = await r.apt.checkAndWait(
			null,
			5000,
			new AbortController().signal,
		);
		expect(out.packages.map((p) => p.name)).toEqual([
			"libssl3t64",
			"openssh-server",
			"base-files",
		]);
		expect(r.helper.apt.starts()).toEqual(["check"]);
		expect(r.apt.runs()[0]).toMatchObject({ kind: "check", actor: null });
	});

	test("is not held back by the half-minute rule of the manual check", async () => {
		const r = mk();
		await checked(r);
		r.clock.t += 1000;
		later(() => r.helper.apt.finish("check", true));
		await expect(
			r.apt.checkAndWait(null, 5000, new AbortController().signal),
		).resolves.toMatchObject({ packages: expect.any(Array) });
	});

	test("a check that failed is an error with apt's words", async () => {
		const r = mk();
		later(() =>
			r.helper.apt.finish("check", false, "E: Failed to fetch http://x\n"),
		);
		await expect(
			r.apt.checkAndWait(null, 5000, new AbortController().signal),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/Failed to fetch/),
		});
	});

	test("refuses while another apt run is going", async () => {
		const r = mk();
		await r.apt.check("owner");
		await expect(
			r.apt.checkAndWait(null, 100, new AbortController().signal),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("waitRun", () => {
	test("answers the run when it ends", async () => {
		const r = mk();
		const run = await r.apt.check("owner");
		later(() => r.helper.apt.finish("check", true));
		await expect(
			r.apt.waitRun(run.id, 5000, new AbortController().signal),
		).resolves.toMatchObject({ id: run.id, state: "succeeded" });
	});

	test("times out, and says so", async () => {
		const r = mk();
		const run = await r.apt.check("owner");
		await expect(
			r.apt.waitRun(run.id, 30, new AbortController().signal),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/did not finish/),
		});
		// the run itself is still running: the wait gave up, the unit did not
		expect((await r.apt.status()).running).toMatchObject({ id: run.id });
	});

	test("stops when the signal is aborted", async () => {
		const r = mk();
		const run = await r.apt.check("owner");
		const abort = new AbortController();
		later(() => abort.abort());
		await expect(
			r.apt.waitRun(run.id, 5000, abort.signal),
		).rejects.toMatchObject({
			message: expect.stringMatching(/cancel/i),
		});
	});

	test("an unknown run is NOT_FOUND", async () => {
		const r = mk();
		await expect(
			r.apt.waitRun("nope", 100, new AbortController().signal),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("upgradeList", () => {
	test("refuses when the last check is older than an hour, as upgrade does", async () => {
		const r = mk();
		await checked(r);
		r.clock.t += HOUR + 1;
		await expect(r.apt.upgradeList(null, ["base-files"])).rejects.toMatchObject(
			{
				code: "INVALID",
			},
		);
		expect(r.helper.apt.starts()).toEqual(["check"]);
	});

	test("refuses without a check, an empty list and a package the check did not list", async () => {
		const r = mk();
		await expect(r.apt.upgradeList(null, ["base-files"])).rejects.toMatchObject(
			{
				code: "INVALID",
			},
		);
		await checked(r);
		await expect(r.apt.upgradeList(null, [])).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			r.apt.upgradeList(null, ["base-files", "nginx"]),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/nginx/),
		});
		expect(r.helper.apt.starts()).toEqual(["check"]);
	});

	test("refuses when apt refreshed its lists after the check, like upgrade", async () => {
		const r = mk({ files: { listsChangedAt: () => T0 + 10 * 60_000 } });
		await checked(r);
		await expect(r.apt.upgradeList(null, ["base-files"])).rejects.toMatchObject(
			{
				code: "CONFLICT",
			},
		);
	});

	test("starts the package-list unit with exactly the names, and records a run of its own kind", async () => {
		const r = mk();
		await checked(r);
		const run = await r.apt.upgradeList("auto", ["libssl3t64", "base-files"]);
		expect(run).toMatchObject({ kind: "upgrade-list", state: "running" });
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade-list"]);
		r.helper.apt.finish("upgrade-list", true);
		await r.apt.sync();
		expect(r.helper.apt.installedLists()).toEqual([
			["libssl3t64", "base-files"],
		]);
		expect(r.apt.runs()[0]).toMatchObject({
			kind: "upgrade-list",
			state: "succeeded",
			summary: "3 packages upgraded",
		});
	});

	test("I-H1: when the script simulated more than once the summary counts the last (real) run, and says what was held back", async () => {
		const r = mk();
		await checked(r);
		await r.apt.upgradeList(null, ["base-files", "libssl3t64"]);
		r.helper.apt.finish(
			"upgrade-list",
			true,
			[
				"5 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
				"neo-held-back: libpam-systemd needs systemd",
				"neo-held-back: libnss-systemd needs systemd",
				"2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
				"2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
				"neo-held-back: libpam-systemd needs systemd",
				"neo-held-back: libnss-systemd needs systemd",
				"",
			].join("\n"),
		);
		await r.apt.sync();
		expect(r.apt.runs()[0]).toMatchObject({
			state: "succeeded",
			summary: "2 packages upgraded, 2 held back",
		});
	});

	test("after it succeeded the hook is called, and no check is started behind the pipeline's back", async () => {
		let calls = 0;
		const r = mk({
			onUpgraded: () => {
				calls += 1;
			},
		});
		await checked(r);
		await r.apt.upgradeList(null, ["base-files"]);
		r.helper.apt.finish("upgrade-list", true);
		await r.apt.sync();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(calls).toBe(1);
		expect(r.helper.apt.starts()).toEqual(["check", "upgrade-list"]);
	});

	test("a refusal by the unit's script is the summary of the failed run", async () => {
		const r = mk();
		await checked(r);
		await r.apt.upgradeList(null, ["base-files"]);
		r.helper.apt.finish(
			"upgrade-list",
			false,
			"Inst x\nneo-refused: the update would remove a package\n",
		);
		await r.apt.sync();
		expect(r.apt.runs()[0]).toMatchObject({
			state: "failed",
			summary: "neo-refused: the update would remove a package",
		});
	});

	test("is refused while another run is going", async () => {
		const r = mk();
		await checked(r);
		await r.apt.check("owner");
		await expect(r.apt.upgradeList(null, ["base-files"])).rejects.toMatchObject(
			{
				code: "CONFLICT",
			},
		);
	});
});

describe("needrestartList and restartServices", () => {
	test("needrestartList starts the unit, waits and answers its log", async () => {
		const r = mk();
		later(() =>
			r.helper.apt.finish(
				"needrestart",
				true,
				"NEEDRESTART-VER: 3.8\nNEEDRESTART-SVC: nginx.service\n",
			),
		);
		const log = await r.apt.needrestartList(5000, new AbortController().signal);
		expect(log).toContain("NEEDRESTART-SVC: nginx.service");
		expect(r.apt.runs()[0]).toMatchObject({
			kind: "needrestart",
			state: "succeeded",
		});
	});

	test("needrestartList fails when its unit fails", async () => {
		const r = mk();
		later(() => r.helper.apt.finish("needrestart", false, "boom\n"));
		await expect(
			r.apt.needrestartList(5000, new AbortController().signal),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("restartServices starts the restart unit and records a run of its own kind", async () => {
		const r = mk();
		const run = await r.apt.restartServices(null);
		expect(run).toMatchObject({ kind: "restart-services", state: "running" });
		expect(r.helper.apt.starts()).toEqual(["restart-services"]);
		r.helper.apt.finish("restart-services", true);
		await r.apt.sync();
		// needrestart keeps to its own rules: what was restarted is for the caller to find out by asking again (C-1)
		expect(r.apt.runs()[0]).toMatchObject({
			state: "succeeded",
			summary: "needrestart ran; it restarts only what its rules allow",
		});
	});

	test("the history of all of them reads back through run()", async () => {
		const r = mk();
		later(() =>
			r.helper.apt.finish("needrestart", true, "NEEDRESTART-VER: 3.8\n"),
		);
		await r.apt.needrestartList(5000, new AbortController().signal);
		const [row] = r.apt.runs();
		expect((await r.apt.run(row?.id ?? "")).log).toContain("NEEDRESTART-VER");
	});
});

describe("busy and bootedAt", () => {
	test("busy is true while a run is going and false when it ended", async () => {
		const r = mk();
		expect(r.apt.busy()).toBe(false);
		await r.apt.check("owner");
		expect(r.apt.busy()).toBe(true);
		r.helper.apt.finish("check", true);
		await r.apt.sync();
		expect(r.apt.busy()).toBe(false);
	});

	test("rebootRequired reads the reboot flag of the host", () => {
		const r = mk({
			files: {
				rebootRequired: () => ({
					required: true,
					packages: ["linux-image-amd64"],
				}),
			},
		});
		expect(r.apt.rebootRequired()).toEqual({
			required: true,
			packages: ["linux-image-amd64"],
		});
	});

	test("M-H4: bootId is the boot id of the host, or null when the files cannot tell", () => {
		expect(mk().apt.bootId()).toBeNull();
		const r = mk({
			files: { bootId: () => "0f1e2d3c-4b5a-4968-8776-655443322110" },
		});
		expect(r.apt.bootId()).toBe("0f1e2d3c-4b5a-4968-8776-655443322110");
	});

	test("bootedAt is now minus the uptime", () => {
		const r = mk();
		expect(r.apt.bootedAt()).toBe(T0 - 3_600_000);
	});
});

describe("security kernels", () => {
	const newer = (installedAt: number, complete = true) => ({
		running: "6.12.38+deb13-amd64",
		newest: "6.12.48+deb13-amd64",
		installedAt,
		complete,
	});

	// the host booted an hour before T0
	test("kernelHold: a kernel the last start did not use, one without its initramfs, or an unreadable /boot; not one that waits for its first start", () => {
		const hold = (kernel: ReturnType<typeof newer> | "unreadable" | null) =>
			mk({
				files: {
					newerKernel: () => kernel,
					kernelRelease: () => "6.12.38+deb13-amd64",
				},
			}).apt.kernelHold();
		const both = {
			running: "6.12.38+deb13-amd64",
			newest: "6.12.48+deb13-amd64",
		};
		expect(hold(null)).toBeNull();
		expect(hold(newer(T0 - 60_000))).toBeNull();
		expect(hold(newer(T0 - 2 * 3_600_000))).toEqual({
			why: "not-used",
			...both,
		});
		expect(hold(newer(T0 - 60_000, false))).toEqual({
			why: "incomplete",
			...both,
		});
		expect(hold("unreadable")).toEqual({
			why: "unreadable",
			running: "6.12.38+deb13-amd64",
			newest: null,
		});
	});

	test.each([
		[
			"apt-old-kernel",
			"The old kernel is still running",
			newer(T0 - 2 * 3_600_000),
		],
		[
			"apt-kernel-incomplete",
			"Do not reboot: kernel 6.12.48+deb13-amd64 has no initramfs",
			newer(T0 - 60_000, false),
		],
		[
			"apt-boot-unreadable",
			"Automatic reboots are off: /boot cannot be read",
			"unreadable" as const,
		],
	])(
		"%s: Home has its own line and, whatever the reboot flag says, asks for no reboot",
		async (id, title, kernel) => {
			const r = mk({
				files: {
					rebootRequired: () => ({ required: true, packages: ["libc6"] }),
					newerKernel: () => kernel,
				},
			});
			expect(r.apt.attention()).toEqual([
				expect.objectContaining({ id, title }),
			]);
			expect((await r.apt.status()).kernelHold?.why).toBeDefined();
		},
	);

	test("a newer kernel installed since the start is a waiting reboot; one the last start did not use is said so", () => {
		// the host booted an hour before T0
		const after = mk({ files: { newerKernel: () => newer(T0 - 60_000) } });
		expect(after.apt.attention()).toEqual([
			expect.objectContaining({
				id: "apt-reboot-required",
				detail: expect.stringContaining(
					"Kernel 6.12.48+deb13-amd64 is installed; this computer still runs 6.12.38+deb13-amd64",
				),
			}),
		]);
		const before = mk({
			files: { newerKernel: () => newer(T0 - 2 * 3_600_000) },
		});
		expect(before.apt.attention()).toEqual([
			expect.objectContaining({
				id: "apt-old-kernel",
				title: "The old kernel is still running",
			}),
		]);
	});

	test("the reboot flag says it already: no second line about the kernel", () => {
		const r = mk({
			files: {
				rebootRequired: () => ({ required: true, packages: [] }),
				newerKernel: () => newer(T0),
			},
		});
		expect(r.apt.attention().map((a) => a.id)).toEqual(["apt-reboot-required"]);
	});

	test("the summary of a list run that brought a kernel counts the list and names the kernel", async () => {
		const installed =
			"neo-kernel-begin\n1 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.\nneo-kernel-installed: linux-image-amd64 6.12.43-1 linux-image-6.12.43+deb13-amd64\n";
		for (const [list, summary] of [
			[
				"3 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.\n",
				"3 packages upgraded, the security kernel 6.12.43+deb13-amd64 installed",
			],
			["", "The security kernel 6.12.43+deb13-amd64 installed"],
		] as const) {
			const r = mk();
			await r.apt.check("owner");
			r.helper.apt.finish("check", true);
			await r.apt.sync();
			const run = await r.apt.upgradeList(null, [], { securityKernel: true });
			r.helper.apt.finish("upgrade-list", true, `${list}${installed}`);
			await r.apt.sync();
			expect((await r.apt.run(run.id)).summary).toBe(summary);
		}
	});

	test("an empty list is refused unless a security kernel may come", async () => {
		const r = mk();
		await r.apt.check("owner");
		r.helper.apt.finish("check", true);
		await r.apt.sync();
		await expect(r.apt.upgradeList(null, [])).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(r.helper.apt.starts()).toEqual(["check"]);
	});
});

describe("kernels on Home", () => {
	const only = (line: string) =>
		`== update ==\n== simulate ==\n== uris ==\n== kernel ==\n${line}\n== end ==\n`;

	test("a security kernel alone is a waiting security update, held or not", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			only(
				"neo-kernel-waiting: linux-image-amd64 6.12.38-1 6.12.48-1 linux-image-6.12.48+deb13-amd64",
			),
		);
		await checked(r);
		expect(r.apt.attention()).toMatchObject([
			{ id: "apt-security-updates", title: "A security kernel waits" },
		]);
		expect(r.apt.waiting()).toBe(1);
	});

	test("a newer kernel of the main archive raises nothing", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			only("neo-kernel-manual: linux-image-amd64 6.12.41-1 6.12.57-1"),
		);
		await checked(r);
		expect(r.apt.attention()).toEqual([]);
		expect(r.apt.waiting()).toBe(0);
		expect((await r.apt.status()).lastCheck?.manualKernels).toHaveLength(1);
	});
});

describe("a held security kernel on Home", () => {
	const log = (simulate: string, held: boolean) =>
		`== update ==\n== simulate ==\n${simulate}== uris ==\n== kernel ==\nneo-kernel-waiting: linux-image-amd64 6.12.38-1 6.12.48-1 linux-image-6.12.48+deb13-amd64\n${held ? "neo-kernel-held: linux-image-amd64 /boot has 20 MB free. Make room first.\n" : ""}== end ==\n`;

	test("is said as held, with the script's sentence and no promise", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(log("", true));
		await checked(r);
		expect(r.apt.attention()).toMatchObject([
			{
				title: "A security kernel is held",
				detail: "/boot has 20 MB free. Make room first.",
			},
		]);
	});

	test("a kernel updated in place counts once, as a package", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			log(
				"Inst linux-image-amd64 [6.12.38-1] (6.12.48-1 Debian-Security:13/stable-security [amd64])\n",
				false,
			),
		);
		await checked(r);
		expect(r.apt.waiting()).toBe(1);
		expect(r.apt.attention()[0]?.title).toBe("1 security update waiting");
		// auto-update holds a kernel package back unless it may reboot: no promise for it
		expect(r.apt.attention()[0]?.detail).toBe("Install them in Maintenance.");
	});

	test("a long reason is cut in the run's summary, so the history can still be read", async () => {
		const r = mk();
		r.helper.apt.setCheckLog(
			log("", false).replace(
				"== end ==",
				"neo-kernel-held: linux-image-amd64 An earlier installation did not finish, or another one is running right now. If this stays, run sudo dpkg --configure -a on this computer. An older kernel is still there.\n== end ==",
			),
		);
		await checked(r);
		const [run] = z.array(AptRun).parse(r.apt.runs());
		expect(run?.summary).toHaveLength(200);
		expect(run?.summary).toMatch(
			/^1 update found \(1 security\); a security kernel is held: An earlier installation did not finish.*…$/,
		);
		const detail = await r.apt.run(run?.id ?? "");
		expect(() => AptRunDetail.parse(detail)).not.toThrow();
	});
});

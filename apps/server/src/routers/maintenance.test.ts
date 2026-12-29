import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
	createHost,
	createMockHelperHandle,
	createMockTerminal,
	type RemoteProcess,
	type RunScriptOptions,
	type SpawnRemoteOptions,
	type TerminalDriver,
} from "@neo/host";
import type { FeatureId, Machine } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, job } from "../db/schema.js";
import { answerWith, SECURITY_SIMULATE } from "../maintenance/test-answers.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const SUDO_PASSWORD = "vm-sudo-Zx81!qq";
const T0 = 1_800_000_000_000;
const VM_ID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";
const STOPPED_ID = "8e7f4d1f-9b63-4a1f-8b4c-1d2e3f4a5b6c";
const ALL: FeatureId[] = ["updates", "machines", "terminal", "terminal.vms"];

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const machine = (over: Partial<Machine> & { id: string; name: string }) =>
	({
		os: { family: "linux", label: "Debian" },
		state: "running",
		ip: "192.168.1.50",
		...over,
	}) as Machine;

/** A fake of the VM side: what ssh would run there. `behaviour` decides what sudo does. */
function fakeVm() {
	const seen = {
		stdin: [] as string[],
		commands: [] as string[][],
		collects: 0,
	};
	const behaviour = { sudoNeedsPassword: true, holdUnit: false };
	const release: Array<() => void> = [];
	function process(
		command: string[],
		out: string,
		code: number,
		stdinDone?: (text: string) => void,
	): RemoteProcess & { stdout: PassThrough } {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		let text = "";
		stdin.on("data", (c) => {
			text += String(c);
		});
		let finish: (code: number | null) => void = () => {};
		const exited = new Promise<{ code: number | null; stderr: string }>(
			(resolve) => {
				finish = (c) => resolve({ code: c, stderr: "" });
			},
		);
		const done = () => {
			stdinDone?.(text);
			stdout.end(out);
			finish(code);
		};
		if (stdinDone) stdin.on("end", done);
		else
			setImmediate(() =>
				stdin.writableEnded ? done() : stdin.on("end", done),
			);
		return { stdin, stdout, exited, kill: () => finish(null) };
	}
	const terminal: Partial<TerminalDriver> = {
		async runScript(o: RunScriptOptions) {
			seen.collects += 1;
			for (const line of answerWith({ simulate: SECURITY_SIMULATE }).split(
				"\n",
			))
				o.onLine?.(line);
			return { code: 0, stdout: "", stderr: "" };
		},
		async spawnRemote({ command }: SpawnRemoteOptions) {
			seen.commands.push(command);
			const [a, b] = command;
			if (a === "systemctl" && b === "is-active")
				return process(command, "inactive\n", 3);
			if (a === "sudo" && b === "-n")
				return process(command, "", behaviour.sudoNeedsPassword ? 1 : 0);
			if (a === "id") return process(command, "neo adm sudo\n", 0);
			if (a === "journalctl" && command.includes("-n0"))
				return process(
					command,
					"-- cursor: s=ab12;i=1;b=cd34;m=1;t=1;x=1\n",
					0,
				);
			if (a === "sudo" && b === "-S")
				return process(command, "", 0, (text) => void seen.stdin.push(text));
			if (a === "journalctl") {
				// the follower: prints the unit's last line and stays until it is stopped
				const p = process(command, "", 0);
				p.stdout.write("Setting up libssl3t64\nneo-apt-exit 0\n");
				return p;
			}
			if (a === "systemctl" && b === "show") {
				if (behaviour.holdUnit) {
					await new Promise<void>((resolve) => release.push(resolve));
				}
				return process(
					command,
					"ActiveState=inactive\nResult=success\nExecMainStatus=0\n",
					0,
				);
			}
			return process(command, "", 0);
		},
	};
	return { seen, behaviour, release, terminal };
}

async function setup(
	options: { features?: FeatureId[]; machines?: Machine[] } = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({
		now: () => clock.t,
		apt: { manual: true },
	});
	const vm = fakeVm();
	const machines = options.machines ?? [
		machine({ id: VM_ID, name: "dev-vm" }),
		machine({ id: STOPPED_ID, name: "old-vm", state: "stopped" }),
	];
	const terminal = {
		...createMockTerminal(() => clock.t),
		...vm.terminal,
	} as TerminalDriver;
	// Both VMs are enrolled for terminal access.
	for (const m of machines)
		db.$client
			.prepare(
				"insert into vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) values (?, ?, 'user', 22, 1, ?)",
			)
			.run(m.id, m.name, `alias-${m.name}`);
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper, terminal },
		clock: () => clock.t,
		services: {
			machines: {
				list: () => machines,
				get: async () => ({ nics: [] }),
				start: () => {},
				stop: () => {},
				subscribe: () => () => {},
				events: new EventEmitter(),
			} as never,
		},
		config: {
			origins: [ORIGIN],
			features: options.features ?? ALL,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	return { app, db, helper, cookie, csrf, clock, vm, machines };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (
	c: Ctx,
	path: string,
	body: unknown,
	over: { csrf?: string | null; cookie?: string | null } = {},
) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(over.cookie === null ? {} : { cookie: over.cookie ?? c.cookie }),
			...(over.csrf === null ? {} : { "x-neo-csrf": over.csrf ?? c.csrf }),
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});

const query = (c: Ctx, path: string, input?: unknown, cookie?: string | null) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie === null ? {} : { cookie: cookie ?? c.cookie },
	});

const data = (r: { json(): { result: { data: unknown } } }) =>
	r.json().result.data;

describe("maintenance router", () => {
	test("the updates feature off answers UNAVAILABLE, and a call without a session is refused", async () => {
		const off = await setup({
			features: ["machines", "terminal", "terminal.vms"],
		});
		expect((await query(off, "maintenance.overview")).statusCode).toBe(503);
		expect(
			(await mutate(off, "maintenance.vm.upgrade", { machineId: VM_ID }))
				.statusCode,
		).toBe(503);
		const c = await setup();
		expect(
			(await query(c, "maintenance.overview", undefined, null)).statusCode,
		).toBe(401);
	});

	test("overview lists the host, then the VMs by name, with the not-covered ones giving a reason", async () => {
		const c = await setup();
		const rows = data(await query(c, "maintenance.overview")) as Array<{
			kind: string;
			name: string;
			state: string;
			reason: string | null;
			action: string | null;
		}>;
		expect(rows.map((r) => [r.kind, r.name])).toEqual([
			["host", expect.any(String)],
			["vm", "dev-vm"],
			["vm", "old-vm"],
			["neo", expect.any(String)],
		]);
		expect(rows[2]).toMatchObject({
			state: "not-covered",
			reason: "stopped",
			action: "start",
		});
		// dev-vm was never collected: failed, never up to date
		expect(rows[1]).toMatchObject({
			state: "failed",
			reason: "not checked yet",
		});
	});

	test("vm.collect looks into the VM and stores the answer; a second call within 30 s uses what is stored", async () => {
		const c = await setup();
		const first = await mutate(c, "maintenance.vm.collect", {
			machineId: VM_ID,
		});
		expect(first.statusCode, first.body).toBe(200);
		expect(data(first)).toMatchObject({ coverage: "ok", name: "dev-vm" });
		expect(c.vm.seen.collects).toBe(1);
		await mutate(c, "maintenance.vm.collect", { machineId: VM_ID });
		expect(c.vm.seen.collects).toBe(1);
		c.clock.t += 31_000;
		await mutate(c, "maintenance.vm.collect", { machineId: VM_ID });
		expect(c.vm.seen.collects).toBe(2);
		expect(
			(await mutate(c, "maintenance.vm.collect", { machineId: STOPPED_ID }))
				.statusCode,
		).toBe(200);
		expect(
			(
				await mutate(c, "maintenance.vm.collect", {
					machineId: "11111111-1111-4111-8111-111111111111",
				})
			).statusCode,
		).toBe(404);
	});

	test("checkAll runs once per 30 s", async () => {
		const c = await setup();
		expect(data(await mutate(c, "maintenance.checkAll", {}))).toEqual({
			started: true,
		});
		expect(data(await mutate(c, "maintenance.checkAll", {}))).toEqual({
			started: false,
		});
		c.clock.t += 31_000;
		expect(data(await mutate(c, "maintenance.checkAll", {}))).toEqual({
			started: true,
		});
		const status = data(await query(c, "maintenance.status")) as {
			checkedAt: number | null;
		};
		expect(status).toHaveProperty("checking");
	});

	test("vm.upgrade refuses a VM that is not covered, an unknown machine and unknown fields", async () => {
		const c = await setup();
		const stopped = await mutate(c, "maintenance.vm.upgrade", {
			machineId: STOPPED_ID,
		});
		expect(stopped.statusCode).toBe(409);
		expect(stopped.body).toMatch(/not covered: stopped/);
		const unknown = await mutate(c, "maintenance.vm.upgrade", {
			machineId: "11111111-1111-4111-8111-111111111111",
		});
		expect(unknown.statusCode).toBe(404);
		const extra = await mutate(c, "maintenance.vm.upgrade", {
			machineId: VM_ID,
			command: "rm -rf /",
		});
		expect(extra.statusCode).toBe(400);
		expect(c.db.select().from(job).all()).toHaveLength(0);
	});

	test("with a password: the job gets the machine only, ssh gets the password on stdin, and it is in no row", async () => {
		const c = await setup();
		const r = await mutate(c, "maintenance.vm.upgrade", {
			machineId: VM_ID,
			password: SUDO_PASSWORD,
		});
		expect(r.statusCode, r.body).toBe(200);
		const started = data(r) as { id: string; kind: string; target: string };
		expect(started).toMatchObject({
			kind: "maintenance.vm.upgrade",
			target: "dev-vm",
		});
		expect(r.body).not.toContain(SUDO_PASSWORD);
		await vi_waitFor(() => c.vm.seen.stdin.length === 1);
		expect(c.vm.seen.stdin).toEqual([`${SUDO_PASSWORD}\n`]);
		// the job ends
		await vi_waitFor(async () => {
			const jobs = data(await query(c, "jobs.list", {})) as Array<{
				state: string;
			}>;
			return jobs[0]?.state === "succeeded" || jobs[0]?.state === "failed";
		});
		// the scan that follows a successful upgrade is another job; this test is about the upgrade
		const rows = c.db
			.select()
			.from(job)
			.all()
			.filter((r) => r.kind === "maintenance.vm.upgrade");
		expect(rows).toHaveLength(1);

		expect(rows[0]?.params).toEqual({ machineId: VM_ID });
		expect(rows[0]?.state).toBe("succeeded");
		const audits = c.db
			.select()
			.from(audit)
			.all()
			.filter((a) => a.action.startsWith("maintenance."));
		expect(audits.map((a) => a.action)).toEqual([
			"maintenance.vm.upgrade",
			"maintenance.vm.upgrade.sudo",
		]);
		expect(audits[0]).toMatchObject({
			target: "dev-vm",
			detail: { sudo: "unknown" },
		});
		expect(audits[1]?.detail).toEqual({ sudo: "password" });
		expect(
			JSON.stringify([rows, audits, c.db.select().from(audit).all()]),
		).not.toContain(SUDO_PASSWORD);
		expect(JSON.stringify(c.vm.seen.commands)).not.toContain(SUDO_PASSWORD);
	});

	test("without a password and a sudo that needs none, nothing is written to stdin", async () => {
		const c = await setup();
		c.vm.behaviour.sudoNeedsPassword = false;
		const r = await mutate(c, "maintenance.vm.upgrade", { machineId: VM_ID });
		expect(r.statusCode, r.body).toBe(200);
		await vi_waitFor(() => c.vm.seen.stdin.length === 1);
		expect(c.vm.seen.stdin).toEqual([""]);
	});

	test("a second upgrade while one runs is refused", async () => {
		const c = await setup();
		c.vm.behaviour.sudoNeedsPassword = false;
		c.vm.behaviour.holdUnit = true;
		const first = await mutate(c, "maintenance.vm.upgrade", {
			machineId: VM_ID,
		});
		expect(first.statusCode, first.body).toBe(200);
		await vi_waitFor(() => c.vm.release.length > 0);
		const second = await mutate(c, "maintenance.vm.upgrade", {
			machineId: VM_ID,
		});
		expect(second.statusCode).toBe(409);
		expect(second.body).toMatch(/already running/);
		c.vm.behaviour.holdUnit = false;
		for (const release of c.vm.release.splice(0)) release();
	});

	test("runs gives the newest upgrades of a VM", async () => {
		const c = await setup();
		c.vm.behaviour.sudoNeedsPassword = false;
		await mutate(c, "maintenance.vm.upgrade", { machineId: VM_ID });
		await vi_waitFor(async () => {
			const runs = data(
				await query(c, "maintenance.runs", { kind: "vm", ref: VM_ID }),
			) as Array<{ state: string }>;
			return runs.length === 1 && runs[0]?.state !== "running";
		});
		const other = data(
			await query(c, "maintenance.runs", { kind: "vm", ref: STOPPED_ID }),
		) as unknown[];
		expect(other).toEqual([]);
		expect(
			data(await query(c, "maintenance.runs", { kind: "host", ref: "host" })),
		).toEqual([]);
	});

	test("badge counts the targets with security updates, and needs a session", async () => {
		const c = await setup();
		expect(data(await query(c, "maintenance.badge"))).toEqual({
			security: 0,
			vulns: 0,
		});
		await mutate(c, "maintenance.vm.collect", { machineId: VM_ID });
		expect(data(await query(c, "maintenance.badge"))).toEqual({
			security: 1,
			vulns: 0,
		});
		expect(
			(await query(c, "maintenance.badge", undefined, null)).statusCode,
		).toBe(401);
	});

	test("the attention item counts security updates waiting in VMs", async () => {
		const c = await setup();
		await mutate(c, "maintenance.vm.collect", { machineId: VM_ID });
		const items = data(await query(c, "attention.list")) as Array<{
			id: string;
			level: string;
			title: string;
			href: string | null;
		}>;
		const item = items.find((i) => i.id === "maintenance-vm-security");
		expect(item).toMatchObject({
			level: "warn",
			title: "2 security updates waiting in a VM",
			href: "/maintenance",
		});
	});
});

/** Polls until `check` is true (the jobs run in this process, a few ticks apart). */
async function vi_waitFor(check: () => boolean | Promise<boolean>, ms = 4000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("timed out");
}

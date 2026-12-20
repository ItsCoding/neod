import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type RunScriptOptions } from "@neo/host";
import type { AptStatusView, Machine } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { JobService } from "../jobs/service.js";
import { makeFakeTrivy } from "../vulns/test-support.js";
import { answerWith, SECURITY_SIMULATE } from "./test-answers.js";
import { CHECK_GAP_MS, createMaintenance } from "./wiring.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const machine = (id: string, name: string, over: Partial<Machine> = {}) =>
	({
		id,
		name,
		state: "running",
		ip: "10.0.0.2",
		os: { family: "linux", label: "Debian" },
		...over,
	}) as Machine;

const dbs: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of dbs.splice(0)) db.$client.close();
});

function setup(
	machines: Machine[],
	answer = () => answerWith({ simulate: SECURITY_SIMULATE }),
	extra: Partial<Parameters<typeof createMaintenance>[0]> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	dbs.push(db);
	let now = 1_000_000;
	const jobs = new JobService({
		db,
		root: "/nonexistent-neo-jobs",
		clock: () => now,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	const register = vi.spyOn(jobs, "register");
	const checks: string[] = [];
	const m = createMaintenance({
		db,
		clock: () => now,
		jobs,
		terminal: {
			async runScript(o: RunScriptOptions) {
				for (const line of answer().split("\n")) o.onLine?.(line);
				return { code: 0, stdout: "", stderr: "" };
			},
			async spawnRemote() {
				throw new Error("not used");
			},
		} as never,
		machines: {
			list: () => machines,
			get: async () => ({ nics: [] }) as never,
		},
		isEnrolled: () => true,
		apt: {
			status: async () =>
				({
					available: true,
					running: null,
					lastCheck: {
						checkedAt: 42,
						packages: [],
						keptBack: [],
						downloadBytes: 0,
					},
					lastCheckError: null,
					reboot: { required: false, packages: [] },
					securityUpdates: {},
				}) as unknown as AptStatusView,
			check: async (actor) => {
				checks.push(String(actor));
				return {} as never;
			},
		},
		hostname: () => "neo-host",
		onError: () => {},
		...extra,
	});
	return {
		m,
		db,
		register,
		checks,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("createMaintenance", () => {
	test("registers the VM upgrade as a job that runs inside the server", () => {
		const s = setup([machine(A, "dev")]);
		// the scan kinds of Trivy are registered next to it
		expect(s.register).toHaveBeenCalledTimes(4);
		const kinds = s.register.mock.calls.map((c) => c[0]);
		expect(kinds.map((k) => k.kind).sort()).toEqual([
			"maintenance.vm.upgrade",
			"vuln.db.update",
			"vuln.image.check",
			"vuln.scan",
		]);
		expect(kinds.every((k) => k.inProcess === true)).toBe(true);
	});

	test("the attention item counts the security updates in covered VMs only", async () => {
		const s = setup([
			machine(A, "dev"),
			machine(B, "web", { state: "stopped" }),
		]);
		expect(s.m.attention()).toEqual([]);
		await s.m.vmCollector.collect(A);
		expect(s.m.attention()).toEqual([
			{
				id: "maintenance-vm-security",
				level: "warn",
				title: "2 security updates waiting in a VM",
				detail: "dev. Open Maintenance to install them.",
				href: "/maintenance",
			},
		]);
	});

	test("two VMs make it plural", async () => {
		const s = setup([machine(A, "dev"), machine(B, "web")]);
		await s.m.vmCollector.collectAll();
		expect(s.m.attention()[0]).toMatchObject({
			title: "4 security updates waiting in VMs",
			detail: "dev, web. Open Maintenance to install them.",
		});
	});

	test("a failed collection does not count, and no item without security updates", async () => {
		const s = setup([machine(A, "dev")], () => answerWith({}));
		await s.m.vmCollector.collect(A);
		expect(s.m.attention()).toEqual([]);
	});

	test("a critical finding with a fix on a public app is an error item with a link to the tab", async () => {
		const s = setup([machine(A, "dev")]);
		vi.spyOn(s.m.vulnViews, "criticalPublicTargets").mockResolvedValue([
			"blog",
		]);
		await s.m.vmCollector.collect(A);
		s.m.attention(); // the first look starts the refresh
		await vi.waitFor(() =>
			expect(s.m.attention().map((i) => i.id)).toContain(
				"maintenance-vuln-critical:blog",
			),
		);
		expect(
			s.m.attention().find((i) => i.id === "maintenance-vuln-critical:blog"),
		).toMatchObject({
			level: "error",
			title: "Critical vulnerability with a fix on a public app: blog",
			href: "/maintenance/vulnerabilities",
		});
	});

	test("a database older than 3 days is a warning, and a fresh one is not", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-wiring-vulns-"));
		try {
			const fake = makeFakeTrivy(join(dir, "bin"));
			const vulns = { bin: fake.bin, cacheDir: join(dir, "cache") };
			fake.setVersion(1_000_000);
			const old = setup([], undefined, { vulns });
			old.advance(4 * 86_400_000 + 1000);
			await old.m.vulns.dbStatus();
			expect(old.m.attention()).toEqual([
				{
					id: "maintenance-vuln-db-old",
					level: "warn",
					title: "Vulnerability database is 4 days old",
					detail:
						"neod updates it at 02:30 every night. Check that this host can reach the internet.",
					href: "/maintenance/vulnerabilities",
				},
			]);
			const fresh = setup([], undefined, { vulns });
			fresh.advance(3_600_000);
			await fresh.m.vulns.dbStatus();
			expect(fresh.m.attention()).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("allow lets a key through once per 30 s", () => {
		const s = setup([]);
		expect(s.m.allow("k")).toBe(true);
		expect(s.m.allow("k")).toBe(false);
		expect(s.m.allow("other")).toBe(true);
		s.advance(CHECK_GAP_MS - 1);
		expect(s.m.allow("k")).toBe(false);
		s.advance(2);
		expect(s.m.allow("k")).toBe(true);
	});

	test("the data of a deleted machine goes", async () => {
		const s = setup([machine(A, "dev")]);
		await s.m.vmCollector.collect(A);
		const count = () =>
			s.db.$client.prepare("select count(*) from maint_vm_check").pluck().get();
		expect(count()).toBe(1);
		s.m.machineDeleted(A);
		expect(count()).toBe(0);
	});

	test("checkAll starts the host check and collects the VMs", async () => {
		const s = setup([machine(A, "dev")]);
		await s.m.checkAll("owner");
		expect(s.checks).toEqual(["owner"]);
		await vi.waitFor(() =>
			expect(s.m.vmCollector.view(machine(A, "dev")).coverage).toBe("ok"),
		);
		await vi.waitFor(async () =>
			expect((await s.m.status()).checking).toBe(false),
		);
		expect((await s.m.status()).checkedAt).toBe(1_000_000);
	});

	test("the status before any Check all reads the host's last check", async () => {
		const s = setup([]);
		expect(await s.m.status()).toEqual({ checking: false, checkedAt: 42 });
	});

	test("securityTargets counts the rows with security updates", async () => {
		const s = setup([machine(A, "dev")]);
		await s.m.vmCollector.collect(A);
		expect(await s.m.securityTargets()).toBe(1);
	});
});

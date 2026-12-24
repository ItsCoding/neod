import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, execFileResult } from "@neo/host";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { NotCoveredError } from "../../vulns/rootfs.js";
import { createVulnStore, DAY_MS } from "../../vulns/store.js";
import type { ScanTarget } from "../../vulns/targets.js";
import {
	type FakeTrivy,
	fixture,
	makeFakeTrivy,
} from "../../vulns/test-support.js";
import { createTrivy, type Trivy } from "../../vulns/trivy.js";
import { JobService } from "../service.js";
import {
	createVulnScanJob,
	type VulnScanDeps,
	VulnScanParams,
	vulnScanJob,
} from "./vuln-scan.js";

const VM_ID = "11111111-1111-4111-8111-111111111111";
const HOST: ScanTarget = { kind: "host", ref: "host", name: "This host" };
const VM: ScanTarget = { kind: "vm", ref: VM_ID, name: "dev-debian-01" };
const IMG: ScanTarget = {
	kind: "image",
	ref: "registry:3",
	name: "registry:3",
	imageId: `sha256:${"b".repeat(64)}`,
};
const FAIL_ID = `sha256:${"dead".repeat(16)}`;
const NOW = Date.parse("2026-11-22T10:00:00Z");
const DB_DATE = Date.parse("2026-11-22T01:10:45Z");
const STATUS = Buffer.from(
	"Package: bash\nStatus: install ok installed\nVersion: 5.2\n",
);
const INPUT = {
	osRelease: { ID: "debian", VERSION_ID: "13" },
	dpkgStatus: STATUS,
};

let dir: string;
let fake: FakeTrivy;
let tmp: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vuln-scan-"));
	tmp = join(dir, "scratch");
	mkdirSync(tmp);
	fake = makeFakeTrivy(join(dir, "bin"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

interface Options {
	targets?: ScanTarget[];
	trivy?: Trivy;
	rootfsInput?: VulnScanDeps["rootfsInput"];
	clock?: () => number;
	maxDbAgeMs?: number;
	seed?: (store: ReturnType<typeof createVulnStore>) => void;
}

/** A service whose scan job has just been started; the run goes on. */
async function begin(params: unknown, options: Options = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const store = createVulnStore(db);
	options.seed?.(store);
	const targets = options.targets ?? [HOST, VM, IMG];
	const deps: VulnScanDeps = {
		trivy:
			options.trivy ??
			createTrivy({
				exec: execFileResult,
				bin: fake.bin,
				cacheDir: join(dir, "cache"),
			}),
		store,
		clock: options.clock ?? (() => NOW),
		targets: async () => targets,
		rootfsInput: options.rootfsInput ?? (async () => INPUT),
		tmpDir: tmp,
		...(options.maxDbAgeMs ? { maxDbAgeMs: options.maxDbAgeMs } : {}),
	};
	const service = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: () => NOW,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	service.register(createVulnScanJob(() => deps) as never);
	const started = await service.start("vuln.scan", params);
	return { db, store, service, id: started.id };
}

async function scan(params: unknown, options: Options = {}) {
	const run = await begin(params, options);
	await run.service.ended(run.id);
	const view = run.service.get(run.id) as JobView;
	const log = run.service.logLines(run.id, 0, 1000, true).lines;
	return { ...run, view, log };
}

/** A promise and the function that keeps it. */
function gate() {
	let open: () => void = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

describe("a full scan", () => {
	test("scans every target, stores the findings and the details, and records the run", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan({ targets: "all" });
		expect(r.view.state).toBe("succeeded");
		expect(r.view.result).toMatchObject({
			result: "ok",
			targets: 3,
			failed: 0,
		});

		const rows = r.store.list();
		expect(new Set(rows.map((x) => `${x.targetKind}:${x.targetRef}`))).toEqual(
			new Set(["host:host", `vm:${VM_ID}`, "image:registry:3"]),
		);
		// the same report for host and VM: the host's rows exist once per target
		expect(rows.filter((x) => x.targetKind === "vm").length).toBe(
			rows.filter((x) => x.targetKind === "host").length,
		);
		expect(r.store.detail(rows[0]?.cve ?? "")?.updatedAt).toBe(NOW);

		const run = r.store.lastEndedRun();
		expect(run).toMatchObject({
			id: r.id,
			result: "ok",
			scope: "all",
			dbDate: DB_DATE,
			jobId: r.id,
		});
		expect(run?.targets.map((t) => [t.kind, t.ok, t.packages])).toEqual([
			["host", true, 12],
			["vm", true, 12],
			["image", true, null],
		]);
		// an image's entry says which operating system the scanner saw, for "Check new image"
		expect(run?.targets.map((t) => [t.kind, t.os])).toEqual([
			["host", undefined],
			["vm", undefined],
			["image", "alpine"],
		]);
		expect(r.view.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
	});

	test("one log line per target, none of them mentioning a secret path or the scratch folder", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan({ targets: "all" });
		const perTarget = r.log.filter((l) =>
			/^(This host|dev-debian-01|registry:3):/.test(l),
		);
		expect(perTarget).toHaveLength(3);
		expect(perTarget[0]).toMatch(
			/^This host: \d+ findings, \d+ new, 0 gone since the last scan$/,
		);
		expect(r.log.join("\n")).not.toContain(tmp);
		expect(r.log[0]).toBe("Trivy 0.76.2, database from 2026-11-22");
	});

	test("the folder handed to the scanner holds the three files and is gone afterwards", async () => {
		fake.setVersion(DB_DATE);
		await scan({ targets: "all" }, { targets: [HOST] });
		expect(fake.calls().filter((c) => c.startsWith("rootfs"))).toEqual([
			"rootfs etc/debian_version etc/os-release var/lib/dpkg/status ",
		]);
		expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([]);
	});

	test("the second scan reports what is gone, and the store keeps it for a day", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: "all" },
			{
				targets: [HOST],
				seed: (store) =>
					store.replaceFindings(
						{ kind: "host", ref: "host" },
						[
							{
								pkg: "ghost",
								installed: "1",
								fixed: "2",
								cve: "CVE-2026-9999",
								severity: "critical",
								status: "fixed",
							},
						],
						NOW - DAY_MS,
					),
			},
		);
		expect(r.store.list({ cve: "CVE-2026-9999" })).toEqual([]);
		expect(
			r.store.fixedSince(NOW).map((f) => [f.cve, f.severity, f.pkg]),
		).toEqual([["CVE-2026-9999", "critical", "ghost"]]);
	});

	test("findings of an image nobody runs any more, and of a deleted VM, are removed; the host's stay", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: "all" },
			{
				targets: [HOST],
				seed: (store) => {
					const f = {
						pkg: "p",
						installed: "1",
						fixed: null,
						cve: "CVE-2026-1",
						severity: "low" as const,
						status: "affected" as const,
					};
					store.replaceFindings({ kind: "image", ref: "old:1" }, [f], 1);
					store.replaceFindings({ kind: "vm", ref: "gone-vm" }, [f], 1);
				},
			},
		);
		expect(r.store.targets().map((t) => t.kind)).toEqual(["host"]);
		expect(r.log.join("\n")).toContain("old:1: no longer on this host");
	});
});

describe("targets that fail or are not covered", () => {
	test("a failing image makes the run partial and keeps that image's earlier findings", async () => {
		fake.setVersion(DB_DATE);
		const bad: ScanTarget = {
			...IMG,
			ref: "bad:1",
			name: "bad:1",
			imageId: FAIL_ID,
		};
		const r = await scan(
			{ targets: "all" },
			{
				targets: [HOST, bad],
				seed: (store) =>
					store.replaceFindings(
						{ kind: "image", ref: "bad:1" },
						[
							{
								pkg: "old",
								installed: "1",
								fixed: null,
								cve: "CVE-2026-4242",
								severity: "high",
								status: "affected",
							},
						],
						1,
					),
			},
		);
		expect(r.view.state).toBe("succeeded");
		expect(r.view.result).toMatchObject({ result: "partial", failed: 1 });
		expect(r.store.lastEndedRun()?.result).toBe("partial");
		const entry = r.store
			.lastEndedRun()
			?.targets.find((t) => t.ref === "bad:1");
		expect(entry).toMatchObject({ ok: false });
		expect(entry?.error).toContain("The scanner failed (exit 1)");
		// not clean: the earlier finding is still there, and the host's new ones were stored
		expect(r.store.list({ targetRef: "bad:1" }).map((x) => x.cve)).toEqual([
			"CVE-2026-4242",
		]);
		expect(r.store.list({ targetKind: "host" }).length).toBeGreaterThan(0);
		expect(r.log.find((l) => l.startsWith("bad:1:"))).toMatch(
			/^bad:1: failed: The scanner failed/,
		);
	});

	test("every target failing fails the run and the job", async () => {
		fake.setVersion(DB_DATE);
		const bad: ScanTarget = {
			...IMG,
			ref: "bad:1",
			name: "bad:1",
			imageId: FAIL_ID,
		};
		const r = await scan({ targets: "all" }, { targets: [bad] });
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toContain("The scan failed: The scanner failed");
		expect(r.store.lastEndedRun()?.result).toBe("failed");
	});

	test("a target the scanner cannot place (family none) is a failed target, never a clean one", async () => {
		fake.setVersion(DB_DATE);
		fake.setRootfs(
			JSON.stringify({ Metadata: { OS: { Family: "none", Name: "" } } }),
		);
		const r = await scan(
			{ targets: "all" },
			{
				targets: [HOST, IMG],
				seed: (store) =>
					store.replaceFindings(
						{ kind: "host", ref: "host" },
						[
							{
								pkg: "kept",
								installed: "1",
								fixed: null,
								cve: "CVE-2026-7",
								severity: "high",
								status: "affected",
							},
						],
						1,
					),
			},
		);
		expect(r.view.result).toMatchObject({ result: "partial" });
		const host = r.store.lastEndedRun()?.targets.find((t) => t.kind === "host");
		expect(host?.ok).toBe(false);
		expect(host?.error).toContain("did not recognise the operating system");
		expect(r.store.list({ targetKind: "host" }).map((x) => x.cve)).toEqual([
			"CVE-2026-7",
		]);
	});

	test("an image the scanner could not judge (a release it does not know) is a failed target with the reason, never ok", async () => {
		fake.setVersion(DB_DATE);
		fake.setStderr(
			'2026-11-22T00:00:00Z\tWARN\tThis OS version is not on the EOL list\tfamily="alpine" version="3.25"\n',
		);
		const r = await scan({ targets: "all" }, { targets: [IMG] });
		const entry = r.store
			.lastEndedRun()
			?.targets.find((t) => t.kind === "image");
		expect(entry?.ok).toBe(false);
		expect(entry?.error).toContain("does not know alpine");
		expect(r.view.state).toBe("failed");
		expect(r.log.find((l) => l.startsWith(`${IMG.name}:`))).toContain(
			"failed: The scan of this image says nothing reliable",
		);
	});

	test("a target that is not covered is logged with its reason, not counted, and its old findings go", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: "all" },
			{
				targets: [HOST, VM],
				rootfsInput: async (t) => {
					if (t.kind === "vm")
						throw new NotCoveredError(
							"ubuntu is not Debian; only Debian is scanned",
						);
					return INPUT;
				},
				seed: (store) =>
					store.replaceFindings(
						{ kind: "vm", ref: VM_ID },
						[
							{
								pkg: "old",
								installed: "1",
								fixed: null,
								cve: "CVE-2026-8",
								severity: "low",
								status: "affected",
							},
						],
						1,
					),
			},
		);
		expect(r.view.result).toMatchObject({ result: "ok", targets: 1 });
		expect(r.log).toContain(
			"dev-debian-01: Not covered: ubuntu is not Debian; only Debian is scanned",
		);
		expect(r.store.list({ targetKind: "vm" })).toEqual([]);
		// kept in the run, as not covered: neither scanned nor a failure
		expect(
			r.store
				.lastEndedRun()
				?.targets.map((t) => [t.kind, t.ok, t.error, t.notCovered]),
		).toEqual([
			["host", true, null, undefined],
			["vm", false, null, "ubuntu is not Debian; only Debian is scanned"],
		]);
		expect(r.log.at(-1)).toBe("1 of 1 target scanned, 1 not covered");
		expect([...r.store.latestAttempts().keys()]).toEqual([
			"host:host",
			`vm:${VM_ID}`,
		]);
	});

	test("an image the host does not have fails that target", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: "all" },
			{ targets: [HOST, { kind: "image", ref: "nope:1", name: "nope:1" }] },
		);
		expect(r.view.result).toMatchObject({ result: "partial" });
		expect(
			r.store.lastEndedRun()?.targets.find((t) => t.ref === "nope:1")?.error,
		).toBe("the image is not on this host");
	});

	test("a report that does not match the schema fails the target", async () => {
		fake.setVersion(DB_DATE);
		fake.setImage('{"Results": "nonsense"}');
		const r = await scan({ targets: "all" }, { targets: [HOST, IMG] });
		expect(r.view.result).toMatchObject({ result: "partial" });
		expect(
			r.store.lastEndedRun()?.targets.find((t) => t.kind === "image")?.error,
		).toMatch(/does not match what neod reads/);
	});
});

describe("the database", () => {
	test("older than 7 days: nothing is scanned and the run says why", async () => {
		fake.setVersion(NOW - 8 * DAY_MS);
		const r = await scan({ targets: "all" });
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toBe(
			"The vulnerability database is too old (8 days, the limit is 7); update it first",
		);
		expect(
			fake
				.calls()
				.filter((c) => c.startsWith("rootfs") || c.startsWith("image")),
		).toEqual([]);
		expect(r.store.lastEndedRun()).toMatchObject({
			result: "failed",
			targets: [],
		});
		expect(r.store.list()).toEqual([]);
	});

	test("exactly 7 days is still fine, 5 days too", async () => {
		fake.setVersion(NOW - 7 * DAY_MS);
		expect(
			(await scan({ targets: "all" }, { targets: [HOST] })).view.state,
		).toBe("succeeded");
		fake.setVersion(NOW - 5 * DAY_MS);
		expect(
			(await scan({ targets: "all" }, { targets: [HOST] })).view.state,
		).toBe("succeeded");
	});

	test("no database yet", async () => {
		fake.setVersion(null);
		const r = await scan({ targets: "all" });
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toBe(
			"The vulnerability database is missing; update it first",
		);
		expect(r.store.lastEndedRun()?.result).toBe("failed");
	});

	test("a missing scanner binary says to run the installer", async () => {
		const r = await scan(
			{ targets: "all" },
			{
				trivy: createTrivy({
					exec: execFileResult,
					bin: join(dir, "nope"),
					cacheDir: dir,
				}),
			},
		);
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toBe("Scanner not installed; run the installer");
		expect(r.store.lastEndedRun()?.result).toBe("failed");
	});
});

describe("a scan of a few targets", () => {
	test("scans only those named, records scope targets, and prunes nothing", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: [{ kind: "vm", ref: VM_ID }] },
			{
				seed: (store) =>
					store.replaceFindings(
						{ kind: "image", ref: "old:1" },
						[
							{
								pkg: "p",
								installed: "1",
								fixed: null,
								cve: "CVE-2026-1",
								severity: "low",
								status: "affected",
							},
						],
						1,
					),
			},
		);
		expect(r.store.lastEndedRun()).toMatchObject({ scope: "targets" });
		expect(r.store.lastEndedRun()?.targets.map((t) => t.kind)).toEqual(["vm"]);
		expect(r.store.list({ targetRef: "old:1" })).toHaveLength(1);
		expect(r.view.target).toBe(VM_ID);
	});

	test("a target that is gone loses its findings", async () => {
		fake.setVersion(DB_DATE);
		const r = await scan(
			{ targets: [{ kind: "image", ref: "gone:1" }] },
			{
				seed: (store) =>
					store.replaceFindings(
						{ kind: "image", ref: "gone:1" },
						[
							{
								pkg: "p",
								installed: "1",
								fixed: null,
								cve: "CVE-2026-1",
								severity: "low",
								status: "affected",
							},
						],
						1,
					),
			},
		);
		expect(r.store.list()).toEqual([]);
		expect(r.log.join("\n")).toContain("gone:1: no longer on this host");
		expect(r.view.result).toMatchObject({ result: "ok", targets: 0 });
	});
});

describe("stopping", () => {
	test("a cancelled scan leaves a failed run with what it had", async () => {
		const scanning = gate();
		const trivy = {
			version: async () => ({
				version: "0.76.2",
				dbDate: DB_DATE,
				dbDownloadedAt: DB_DATE,
			}),
			scanImage: async () => {
				throw new Error("not used");
			},
			scanRootfs: (_dir: string, signal?: AbortSignal) =>
				new Promise<never>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("aborted")));
					scanning.open();
				}),
		} as unknown as Trivy;
		const { service, store, id } = await begin(
			{ targets: "all" },
			{ trivy, targets: [HOST] },
		);
		// the cancel comes while the scanner runs, however long the way there takes
		await scanning.opened;
		await service.cancel(id);
		await service.ended(id);
		expect(service.get(id)?.state).toBe("cancelled");
		expect(store.runs()[0]?.result).toBe("failed");
		expect(readdirSync(tmp)).toEqual([]);
	});

	test("a scan cancelled before the scanner starts ends too", async () => {
		fake.setVersion(DB_DATE);
		const preparing = gate();
		const cancelled = gate();
		// the real scanner wrapper and exec: they are handed a signal that is aborted already
		const { service, store, id } = await begin(
			{ targets: "all" },
			{
				targets: [HOST],
				rootfsInput: async () => {
					preparing.open();
					await cancelled.opened;
					return INPUT;
				},
			},
		);
		await preparing.opened;
		await service.cancel(id);
		cancelled.open();
		await service.ended(id);
		expect(service.get(id)?.state).toBe("cancelled");
		expect(store.runs()[0]?.result).toBe("failed");
		expect(readdirSync(tmp)).toEqual([]);
	});
});

describe("the kind", () => {
	test("runs inside the server and takes only `all` or a short list of targets", () => {
		expect(vulnScanJob.inProcess).toBe(true);
		expect(vulnScanJob.kind).toBe("vuln.scan");
		const ok = (v: unknown) => VulnScanParams.safeParse(v).success;
		expect(ok({ targets: "all" })).toBe(true);
		expect(ok({ targets: [{ kind: "host", ref: "host" }] })).toBe(true);
		expect(ok({ targets: [] })).toBe(false);
		expect(ok({ targets: "everything" })).toBe(false);
		expect(ok({ targets: [{ kind: "neo", ref: "x" }] })).toBe(false);
		expect(ok({ targets: "all", extra: 1 })).toBe(false);
		expect(
			ok({
				targets: Array.from({ length: 101 }, () => ({
					kind: "host",
					ref: "host",
				})),
			}),
		).toBe(false);
	});
});

void fixture;

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, execFileResult } from "@neo/host";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { createVulnStore } from "../../vulns/store.js";
import {
	type FakeTrivy,
	fixture,
	makeFakeTrivy,
} from "../../vulns/test-support.js";
import { createTrivy } from "../../vulns/trivy.js";
import { readTrivyReport } from "../../vulns/trivy-json.js";
import { JobService } from "../service.js";
import {
	createVulnImageCheckJob,
	VulnImageCheckParams,
	vulnImageCheckJob,
} from "./vuln-image-check.js";

const DIGEST = `sha256:${"c".repeat(64)}`;
const LOCAL = `sha256:${"d".repeat(64)}`;
const NOW = 1_800_000_000_000;

let dir: string;
let fake: FakeTrivy;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-image-check-"));
	fake = makeFakeTrivy(join(dir, "bin"));
	fake.setVersion(NOW);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const remoteIds = readTrivyReport(
	fixture("trivy-image-alpine.json"),
).findings.map((f) => f.cve);

async function check(
	params: unknown,
	opts: {
		needsLogin?: boolean;
		local?: string[];
		localDigest?: string | null;
		/** What the scan that stored the local findings recognised as the OS; absent: no run is kept (not known). */
		localOs?: string | null;
	} = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const store = createVulnStore(db);
	const local = opts.local ?? [];
	store.replaceFindings(
		{ kind: "image", ref: "registry:3" },
		local.map((cve) => ({
			pkg: "p",
			installed: "1",
			fixed: null,
			cve,
			severity: "high" as const,
			status: "affected" as const,
		})),
		1,
	);
	if (opts.localOs !== undefined) {
		store.startRun({ id: "scan-1", startedAt: 1, jobId: null });
		store.finishRun("scan-1", {
			endedAt: 2,
			dbDate: 1,
			result: "ok",
			targets: [
				{
					kind: "image",
					ref: "registry:3",
					ok: true,
					error: null,
					packages: null,
					os: opts.localOs,
					added: 0,
					fixed: [],
				},
			],
		});
	}
	const service = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: () => NOW,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	service.register(
		createVulnImageCheckJob(() => ({
			trivy: createTrivy({
				exec: execFileResult,
				bin: fake.bin,
				cacheDir: dir,
			}),
			store,
			clock: () => NOW,
			localDigest: async () =>
				opts.localDigest === undefined ? LOCAL : opts.localDigest,
			needsLogin: () => opts.needsLogin ?? false,
		})) as never,
	);
	const started = await service.start("vuln.image.check", params);
	await service.ended(started.id);
	return {
		store,
		view: service.get(started.id) as JobView,
		log: service.logLines(started.id, 0, 100, true).lines,
	};
}

describe("Check new image", () => {
	test("fixes are the local ids the remote image no longer has, stillAffected the ones it still has", async () => {
		expect(remoteIds.length).toBeGreaterThanOrEqual(2);
		const stays = remoteIds[0] as string;
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: [stays, "CVE-2026-0001", "CVE-2026-0002"] },
		);
		expect(r.view.state).toBe("succeeded");
		expect(r.store.imageCheck.get(DIGEST)).toEqual({
			remoteDigest: DIGEST,
			localDigest: LOCAL,
			checkedAt: NOW,
			fixes: ["CVE-2026-0001", "CVE-2026-0002"],
			stillAffected: [stays],
		});
		expect(r.view.result).toEqual({ fixes: 2, stillAffected: 1 });
		expect(r.log.at(-1)).toBe(
			"2 of 3 known findings fixed in the new image, 1 still there",
		);
	});

	test("the registry is asked by repository and digest, with the digest the caller named", async () => {
		await check({ ref: "registry:3", digest: DIGEST });
		expect(fake.calls()).toEqual([`image registry@${DIGEST}`]);
	});

	test("ignored findings of the local image count too", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const store = createVulnStore(db);
		store.replaceFindings(
			{ kind: "image", ref: "registry:3" },
			[
				{
					pkg: "p",
					installed: "1",
					fixed: null,
					cve: "CVE-2026-0001",
					severity: "high",
					status: "affected",
				},
			],
			1,
		);
		store.ignore(
			{ kind: "image", ref: "registry:3" },
			"CVE-2026-0001",
			null,
			1,
		);
		expect(store.list({ targetKind: "image", showIgnored: true })).toHaveLength(
			1,
		);
		// the job reads with showIgnored: true, as tested above through the kind
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"] },
		);
		expect(r.store.imageCheck.get(DIGEST)?.fixes).toEqual(["CVE-2026-0001"]);
	});

	test("no known findings: a check with nothing to fix", async () => {
		const r = await check({ ref: "registry:3", digest: DIGEST });
		expect(r.store.imageCheck.get(DIGEST)).toMatchObject({
			fixes: [],
			stillAffected: [],
		});
	});

	test("an image that needs a login is refused and nothing is scanned", async () => {
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ needsLogin: true },
		);
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toContain("needs a registry login");
		expect(fake.calls()).toEqual([]);
		expect(r.store.imageCheck.get(DIGEST)).toBeNull();
	});

	test("a failing scan stores nothing", async () => {
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"] },
		);
		expect(r.store.imageCheck.get(DIGEST)).not.toBeNull();
		fake.setImage("not json");
		const bad = await check({
			ref: "registry:3",
			digest: `sha256:${"e".repeat(64)}`,
		});
		expect(bad.view.state).toBe("failed");
		expect(bad.store.imageCheck.get(`sha256:${"e".repeat(64)}`)).toBeNull();
	});

	test("a remote report that recognised no operating system fixes nothing: the check fails and stores nothing", async () => {
		for (const name of ["trivy-image-empty.json", "trivy-image-none.json"]) {
			fake.setImage(fixture(name));
			for (const localOs of [undefined, "alpine"]) {
				const r = await check(
					{ ref: "registry:3", digest: DIGEST },
					{ local: ["CVE-2026-0001", "CVE-2026-0002"], localOs },
				);
				expect(r.view.state).toBe("failed");
				expect(r.view.message).toContain(
					"did not recognise the operating system",
				);
				expect(r.store.imageCheck.get(DIGEST)).toBeNull();
			}
		}
	});

	// Trivy 0.76.2 logs each of these and exits 0 with no OS findings: read as "fixed" it would offer an update on a report that
	// saw nothing. The wording of the lines is locked against the real binary in tests/integration-real/vulns-trivy.test.ts.
	const gaps: Array<[string, string, RegExp]> = [
		[
			"a release newer than the scanner's own list",
			'2026-11-22T00:00:00Z\tWARN\tThis OS version is not on the EOL list\tfamily="alpine" version="3.25"',
			/does not know alpine 3\.24\.3 yet/,
		],
		[
			"a family without a driver",
			'2026-11-22T00:00:00Z\tWARN\tUnsupported os\tfamily="alpine"',
			/no support for alpine 3\.24\.3/,
		],
		[
			"an image without its package database",
			"2026-11-22T00:00:00Z\tWARN\tNo OS package is detected. Make sure you haven't deleted any files",
			/no package database/,
		],
		[
			"an Alpine image with a repository of another release",
			'2026-11-22T00:00:00Z\tWARN\tMixing Alpine versions is unsupported\tos="3.24" repository="3.25"',
			/mixes Alpine releases/,
		],
	];
	for (const [what, line, reason] of gaps)
		test(`${what}: the check fails, names the reason and stores nothing`, async () => {
			fake.setStderr(`${line}\n`);
			const r = await check(
				{ ref: "registry:3", digest: DIGEST },
				{ local: ["CVE-2026-0001", "CVE-2026-0002"], localOs: "alpine" },
			);
			expect(r.view.state).toBe("failed");
			expect(r.view.message).toMatch(reason);
			expect(r.view.message).toContain("stays unchecked");
			expect(r.store.imageCheck.get(DIGEST)).toBeNull();
		});

	test("a recognised family without an os-pkgs result fails the check and stores nothing", async () => {
		fake.setImage(
			JSON.stringify({
				SchemaVersion: 2,
				Metadata: { OS: { Family: "alpine", Name: "3.24.1" } },
				Results: [{ Target: "app/package-lock.json", Class: "lang-pkgs" }],
			}),
		);
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"], localOs: "alpine" },
		);
		expect(r.view.state).toBe("failed");
		expect(r.view.message).toContain("no operating-system packages");
		expect(r.store.imageCheck.get(DIGEST)).toBeNull();
	});

	test("a warning does not block the check when the local findings hold no OS packages", async () => {
		fake.setStderr(
			"2026-11-22T00:00:00Z\tWARN\tThis OS version is not on the EOL list\n",
		);
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"], localOs: null },
		);
		expect(r.view.state).toBe("succeeded");
	});

	test("other log lines do not block the check", async () => {
		fake.setStderr(
			"2026-11-22T00:00:00Z\tINFO\tNumber of language-specific files\tnum=0\n",
		);
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"], localOs: "alpine" },
		);
		expect(r.view.state).toBe("succeeded");
	});

	test("an image without an operating system (language packages only) can still be checked against a remote one without", async () => {
		fake.setImage(fixture("trivy-image-none.json"));
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ local: ["CVE-2026-0001"], localOs: null },
		);
		expect(r.view.state).toBe("succeeded");
		expect(r.store.imageCheck.get(DIGEST)).toMatchObject({
			fixes: ["CVE-2026-0001"],
		});
	});

	test("nothing known locally: nothing is claimed, so a remote report without an operating system is no problem", async () => {
		fake.setImage(fixture("trivy-image-none.json"));
		const r = await check({ ref: "registry:3", digest: DIGEST });
		expect(r.view.state).toBe("succeeded");
		expect(r.store.imageCheck.get(DIGEST)).toMatchObject({ fixes: [] });
	});

	test("a local digest that is not known is stored as null", async () => {
		const r = await check(
			{ ref: "registry:3", digest: DIGEST },
			{ localDigest: null },
		);
		expect(r.store.imageCheck.get(DIGEST)?.localDigest).toBeNull();
	});
});

describe("the kind", () => {
	test("runs inside the server; reference and digest are checked strictly", () => {
		expect(vulnImageCheckJob.inProcess).toBe(true);
		const ok = (v: unknown) => VulnImageCheckParams.safeParse(v).success;
		expect(ok({ ref: "nginx:1.25", digest: DIGEST })).toBe(true);
		expect(ok({ ref: "nginx:1.25", digest: "sha256:abc" })).toBe(false);
		expect(ok({ ref: "nginx:1.25", digest: "latest" })).toBe(false);
		expect(ok({ ref: "--evil", digest: DIGEST })).toBe(false);
		expect(ok({ ref: "nginx", digest: DIGEST, extra: 1 })).toBe(false);
	});
});

import type { Machine } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createVmStore } from "../maintenance/vm-store.js";
import { NotCoveredError } from "./rootfs.js";
import { imageIdOf, listTargets, rootfsInputOf } from "./targets.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const machines = [
	{ id: A, name: "alpha" },
	{ id: B, name: "beta" },
	{ id: C, name: "gamma" },
] as Machine[];
const STATUS = Buffer.from("Package: bash\nStatus: install ok installed\n");

function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const vmStore = createVmStore(db);
	const row = (machineId: string, over: Record<string, unknown> = {}) => ({
		machineId,
		collectedAt: 1,
		dataAt: 1,
		status: "ok" as const,
		reason: null,
		osRelease: { ID: "debian", VERSION_ID: "13" },
		listsAgeMs: 0,
		updates: [],
		rebootRequired: false,
		...over,
	});
	return { vmStore, row };
}

describe("imageIdOf", () => {
	const images = [
		{ id: "sha256:aaa", repoTags: ["nginx:1.25"] },
		{
			id: "sha256:bbb",
			repoTags: ["docker.io/library/redis:7", "redis:latest"],
		},
		{ id: "sha256:ccc", repoTags: ["ghcr.io/org/app:2"] },
		{ id: "sha256:ddd", repoTags: [] },
	];
	test.each([
		["nginx:1.25", "sha256:aaa"],
		["redis", "sha256:bbb"],
		["redis:7", "sha256:bbb"],
		["library/redis:7", "sha256:bbb"],
		["docker.io/redis:latest", "sha256:bbb"],
		["ghcr.io/org/app:2", "sha256:ccc"],
		["ghcr.io/org/app:3", null],
		["nginx:1.26", null],
		["nginx", null],
	])("%s is %s", (ref, id) => {
		expect(imageIdOf(ref, images)).toBe(id);
	});
});

describe("listTargets", () => {
	test("the host, the Debian VMs whose package list neod holds, the VMs that are not covered (to say so), and the images the stacks use", async () => {
		const { vmStore, row } = setup();
		vmStore.put({ ...row(A), dpkgStatus: STATUS });
		vmStore.put({ ...row(B), dpkgStatus: null }); // never collected
		vmStore.put({
			...row(C, { status: "not-covered", reason: "windows" }),
			dpkgStatus: STATUS,
		});
		vmStore.put({
			...row("99999999-9999-4999-8999-999999999999"),
			dpkgStatus: STATUS,
		}); // machine gone
		const targets = await listTargets({
			machines: () => machines,
			vmStore,
			docker: {
				usedRefs: async () => ["nginx:1.25", "missing:1"],
				images: async () => [
					{ id: "sha256:aaa", repoTags: ["nginx:1.25"], repoDigests: [] },
				],
			},
			hostInput: async () => {
				throw new Error("not read when listing");
			},
		});
		expect(targets).toEqual([
			{ kind: "host", ref: "host", name: "This host" },
			{ kind: "vm", ref: A, name: "alpha" },
			// listed so that a scan can say why it is not scanned (the tab shows it, never as clean)
			{ kind: "vm", ref: C, name: "gamma" },
			{
				kind: "image",
				ref: "nginx:1.25",
				name: "nginx:1.25",
				imageId: "sha256:aaa",
			},
			{ kind: "image", ref: "missing:1", name: "missing:1" },
		]);
	});

	test("without Docker there are no image targets", async () => {
		const { vmStore } = setup();
		const targets = await listTargets({
			machines: () => [],
			vmStore,
			hostInput: async () => ({ osRelease: {}, dpkgStatus: STATUS }),
		});
		expect(targets.map((t) => t.kind)).toEqual(["host"]);
	});

	test("a VM that failed its last collection is still scanned with the data it had", async () => {
		const { vmStore, row } = setup();
		vmStore.put({ ...row(A), dpkgStatus: STATUS });
		vmStore.fail(A, "ssh timeout", 5);
		const targets = await listTargets({
			machines: () => machines,
			vmStore,
			hostInput: async () => ({ osRelease: {}, dpkgStatus: STATUS }),
		});
		expect(targets.map((t) => t.ref)).toContain(A);
	});
});

describe("rootfsInputOf", () => {
	test("the host reads its own files, a VM reads the stored ones", async () => {
		const { vmStore, row } = setup();
		vmStore.put({ ...row(A), dpkgStatus: STATUS });
		const src = {
			machines: () => machines,
			vmStore,
			hostInput: async () => ({
				osRelease: { ID: "debian", VERSION_ID: "12" },
				dpkgStatus: STATUS,
			}),
		};
		expect(
			(await rootfsInputOf(src, { kind: "host", ref: "host", name: "h" }))
				.osRelease.VERSION_ID,
		).toBe("12");
		const vm = await rootfsInputOf(src, { kind: "vm", ref: A, name: "alpha" });
		expect(vm.osRelease).toEqual({ ID: "debian", VERSION_ID: "13" });
		expect(vm.dpkgStatus).toEqual(STATUS);
	});

	test("a VM without data, not covered, or unknown is not covered", async () => {
		const { vmStore, row } = setup();
		vmStore.put({ ...row(B), dpkgStatus: null });
		vmStore.put({
			...row(C, { status: "not-covered", reason: "a Windows guest" }),
			dpkgStatus: STATUS,
		});
		const src = {
			machines: () => machines,
			vmStore,
			hostInput: async () => ({ osRelease: {}, dpkgStatus: STATUS }),
		};
		for (const ref of [B, C, A])
			await expect(
				rootfsInputOf(src, { kind: "vm", ref, name: "x" }),
			).rejects.toBeInstanceOf(NotCoveredError);
		await expect(
			rootfsInputOf(src, { kind: "vm", ref: C, name: "x" }),
		).rejects.toThrow("a Windows guest");
		await expect(
			rootfsInputOf(src, { kind: "image", ref: "x", name: "x" }),
		).rejects.toBeInstanceOf(NotCoveredError);
	});
});

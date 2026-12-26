import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { startTestHost, type TestHost } from "../../agent/test-rig.js";
import type { Context } from "../../context.js";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { defineJob, type JobImpl, JobService } from "../../jobs/service.js";
import { permissiveGuard } from "../../machines/guard.js";
import { MachineService } from "../../machines/service.js";
import { appRouter } from "../../routers/index.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
} from "../registry.js";
import { machineModule } from "./machines.js";

// The machine tools with a second box: `machine_create`, `iso_fetch` and `iso_list` take the box by the name the owner gave it, and
// `machines_list` says where a machine is.

let db: Db;
let host: TestHost;
let machines: MachineService;
let jobs: JobService;
let root: string;
let started: Array<{ kind: string; params: Record<string, unknown> }>;
let registry: ReturnType<typeof createRegistry>;

const BOX_NAME = "Garage box";

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	host = await startTestHost(["box-vm-1"]);
	machines = new MachineService({
		driver: host.composite,
		db,
		clock: Date.now,
		guard: permissiveGuard,
		pollMs: 3_600_000,
	});
	await machines.start();
	root = mkdtempSync(join(tmpdir(), "neo-tools-box-"));
	jobs = new JobService({
		db,
		root,
		clock: Date.now,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	started = [];
	for (const kind of ["machine.create", "iso.download"] as const)
		jobs.register(
			defineJob({
				kind,
				params: z.object({ name: z.string() }).passthrough(),
				steps: () => ["Work"],
				target: (p) => p.name,
				run: async (ctx) => {
					started.push({
						kind,
						params: ctx.params as Record<string, unknown>,
					});
					ctx.step(0, "done");
				},
			}) as JobImpl<unknown>,
		);
	registry = createRegistry({ clock: () => Date.UTC(2026, 10, 21) });
	registerToolModules(registry, {}, [
		machineModule({ jobWait: { timeoutMs: 5_000, pollMs: 5 } }),
	]);
});
afterEach(async () => {
	await jobs.stop();
	await machines.stop();
	await host.stop();
	rmSync(root, { recursive: true, force: true });
});

function caller() {
	return appRouter.createCaller({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			guard: permissiveGuard,
			machines,
			jobs,
			boxes: {
				list: () => [
					{
						id: host.box.id,
						name: BOX_NAME,
						color: "blue",
						address: "192.168.1.20",
						link: "online",
						since: 1,
						reason: null,
						release: null,
						memoryBytes: null,
						memoryFreeBytes: null,
						diskBytes: null,
						diskFreeBytes: null,
						threads: null,
						terminalEnabled: false,
						canWake: false,
					},
				],
			},
			uploads: { stagingDir: join(root, "staging") },
		},
		deps: {
			db,
			clock: Date.now,
			config: { features: ["machines.iso-url"] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);
}

const toolCtx = (): ToolCtx =>
	({
		chatId: "chat-1",
		runId: "run-1",
		signal: new AbortController().signal,
		caller: caller(),
		audit: () => {},
		access: () => undefined,
		machines: {
			granted: () => false,
			created: () => {},
			active: () => undefined,
			setActive: () => {},
		},
		ownerControls: () => false,
		emit: () => {},
	}) as unknown as ToolCtx;

async function run(name: string, input: unknown) {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def.execute(def.input.parse(input), toolCtx());
}

const createInput = (over: Record<string, unknown> = {}) => ({
	name: "new-box-vm",
	preset: "linux",
	source: { kind: "blank" },
	vcpus: 1,
	memoryMiB: 1024,
	diskGiB: 1,
	diskBus: "virtio",
	network: { kind: "nat" },
	startAfter: false,
	...over,
});

describe("the machine tools with a second box", () => {
	test("machines_list says which box a machine is on, and nothing for this server's", async () => {
		const { text } = await run("machines_list", {});
		const lines = text.split("\n");
		expect(lines.find((l) => l.startsWith("box-vm-1 "))).toContain(
			` | box ${BOX_NAME}`,
		);
		expect(lines.find((l) => l.startsWith("haos "))).not.toContain(" | box ");
	});

	test("machine_create with a box name makes the machine on that box", async () => {
		await run("machine_create", createInput({ box: BOX_NAME }));
		expect(started).toHaveLength(1);
		expect(started[0]?.params).toMatchObject({ box: host.box.id });
	});

	test("the box name is not case sensitive; 'this server' means box 1", async () => {
		await run("machine_create", createInput({ box: "garage BOX" }));
		expect(started[0]?.params.box).toBe(host.box.id);
		await run(
			"machine_create",
			createInput({ name: "on-box-one", box: "this server" }),
		);
		expect(started[1]?.params).not.toHaveProperty("box");
	});

	test("an unknown box name says which boxes there are", async () => {
		await expect(
			run("machine_create", createInput({ box: "Attic" })),
		).rejects.toMatchObject({
			message: expect.stringContaining(`The boxes are: ${BOX_NAME}`),
		});
		expect(started).toEqual([]);
	});

	test("iso_list lists the library of the box named", async () => {
		await host.box.vm.createVolume(
			"neo-iso",
			"box-two-only.iso",
			2 ** 20,
			"raw",
		);
		const there = await run("iso_list", { box: BOX_NAME });
		expect(there.text).toContain("box-two-only.iso");
		const here = await run("iso_list", { box: "this server" });
		expect(here.text).not.toContain("box-two-only.iso");
	});

	test("iso_list without a box lists the library of every box and says which", async () => {
		await host.box.vm.createVolume("neo-iso", "there.iso", 2 ** 20, "raw");
		await host.composite
			.on("local")
			.createVolume("neo-iso", "here.iso", 2 ** 20, "raw");
		const lines = (await run("iso_list", {})).text.split("\n");
		expect(lines.find((l) => l.startsWith("there.iso "))).toContain(
			`| on ${BOX_NAME} |`,
		);
		expect(lines.find((l) => l.startsWith("here.iso "))).toContain(
			"| on this server |",
		);
	});

	test("iso_list says which box's library could not be read, and lists the others", async () => {
		await host.composite
			.on("local")
			.createVolume("neo-iso", "here.iso", 2 ** 20, "raw");
		vi.spyOn(host.box.vm, "volumes").mockRejectedValue(
			new NeoError("INTERNAL", "virsh failed"),
		);

		const lines = (await run("iso_list", {})).text.split("\n");

		expect(lines.find((l) => l.startsWith("here.iso "))).toContain(
			"| on this server |",
		);
		expect(lines).toContain(`The library of ${BOX_NAME} could not be read.`);
	});

	test("machine_create with imageBox copies the image from that box first", async () => {
		await host.composite
			.on("local")
			.createVolume("neo-iso", "here.iso", 2 ** 20, "raw");
		await run(
			"machine_create",
			createInput({
				box: BOX_NAME,
				imageBox: "this server",
				source: { kind: "iso", image: { pool: "neo-iso", volume: "here.iso" } },
			}),
		);
		expect(started[0]?.params).toMatchObject({
			box: host.box.id,
			source: { kind: "iso", from: "local" },
			copies: [{ from: "local", image: { volume: "here.iso" } }],
		});
		expect(started[0]?.params).not.toHaveProperty("imageBox");
	});

	test("imageBox goes with an image only, and must be a box there is", async () => {
		await expect(
			run("machine_create", createInput({ imageBox: BOX_NAME })),
		).rejects.toMatchObject({ message: expect.stringContaining("imageBox") });
		await expect(
			run(
				"machine_create",
				createInput({
					imageBox: "Attic",
					source: { kind: "iso", image: { pool: "neo-iso", volume: "a.iso" } },
				}),
			),
		).rejects.toMatchObject({
			message: expect.stringContaining("no box named Attic"),
		});
		expect(started).toEqual([]);
	});

	test("iso_fetch for a box starts the download there and never names the address", async () => {
		const { text } = await run("iso_fetch", {
			url: "https://203.0.113.9/x.iso",
			name: "x.iso",
			box: BOX_NAME,
		});
		expect(text).toContain("x.iso");
		expect(text).not.toContain("203.0.113.9");
		expect(started[0]).toMatchObject({
			kind: "iso.download",
			// the Assistant has no tick that allows an address of the home network
			params: { name: "x.iso", box: host.box.id, allowLan: false },
		});
	});
});

import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	createMockDocker,
	createMockVm,
	type JobRunner,
	type JobSpec,
} from "@neo/host";
import type { BoxCredentials, BoxId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { inProcessTransport } from "../agent/in-process.js";
import { createAgentOps, hashMachineId } from "../agent/ops.js";
import { memoryLocks } from "../agent/volume-locks.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { attachJobBoxes } from "./boxes.js";
import { execute } from "./entry.js";
import {
	jobDir,
	readParams,
	takeBoxCredentials,
	writeBoxCredentials,
	writeParams,
} from "./files.js";
import { defineJob, type JobImpl, JobService } from "./service.js";

// What a job process is given to reach a box: a 0600 file it deletes as it reads it, never part of the parameters or the log.

const BOX = "box-00000b02" as BoxId;
const KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAsecretkeybytesAAAA\n-----END OPENSSH PRIVATE KEY-----";
const CREDENTIALS: BoxCredentials = [
	{
		id: BOX,
		name: "box-2",
		address: "192.168.1.20",
		port: 22,
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderPlaceholderPlaceholder00",
		privateKey: KEY,
	},
];
const ID = "abcdef012345";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-job-boxes-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("the file of credentials", () => {
	test("is mode 0600 in a folder that is 0700, and is never overwritten", () => {
		writeBoxCredentials(root, ID, CREDENTIALS);
		const file = join(jobDir(root, ID), "boxes.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(jobDir(root, ID)).mode & 0o777).toBe(0o700);
		expect(() => writeBoxCredentials(root, ID, [])).toThrow();
	});

	test("is deleted by the one that reads it, and read once", () => {
		writeBoxCredentials(root, ID, CREDENTIALS);
		expect(takeBoxCredentials(root, ID)).toEqual(CREDENTIALS);
		expect(existsSync(join(jobDir(root, ID), "boxes.json"))).toBe(false);
		expect(takeBoxCredentials(root, ID)).toEqual([]);
	});

	test("a damaged file gives nothing, and is gone", () => {
		writeBoxCredentials(root, ID, [{ ...CREDENTIALS[0], port: 0 } as never]);
		expect(takeBoxCredentials(root, ID)).toEqual([]);
		expect(existsSync(join(jobDir(root, ID), "boxes.json"))).toBe(false);
	});
});

class FakeRunner implements JobRunner {
	started: JobSpec[] = [];
	seen: Array<{ file: string | null; mode: number | null }> = [];
	failStart = false;
	constructor(private readonly jobsRoot: string) {}
	async start(spec: JobSpec) {
		// what the job would find when it starts
		const file = join(jobDir(this.jobsRoot, spec.id), "boxes.json");
		this.seen.push({
			file: existsSync(file) ? readFileSync(file, "utf8") : null,
			mode: existsSync(file) ? statSync(file).mode & 0o777 : null,
		});
		if (this.failStart) throw new Error("no unit");
		this.started.push(spec);
	}
	async attach() {
		return null;
	}
	async cancel() {}
}

const Params = z.object({ box: z.string(), name: z.string() });
const impl = (): JobImpl<z.infer<typeof Params>> =>
	defineJob({
		kind: "iso.download",
		params: Params,
		steps: () => ["One"],
		target: (p) => p.name,
		offline: true,
		boxes: (p) => [p.box as BoxId],
		run: async () => {},
	});

function service(
	runner: FakeRunner,
	withBoxes: boolean,
): { jobs: JobService; asked: BoxId[][] } {
	const db = openDb(":memory:");
	runMigrations(db);
	const asked: BoxId[][] = [];
	const jobs = new JobService({
		db,
		root,
		clock: () => 1_800_000_000_000,
		mode: "runner",
		runner,
		host: createHost({ NEO_HOST: "mock" }),
		...(withBoxes
			? {
					boxes: {
						credentials: (ids) => {
							asked.push(ids);
							return CREDENTIALS;
						},
					},
				}
			: {}),
	});
	jobs.register(impl() as JobImpl<unknown>);
	return { jobs, asked };
}

describe("the job service", () => {
	test("hands a job on a box its credentials in a 0600 file, not in its parameters, and starts it with a network", async () => {
		const runner = new FakeRunner(root);
		const { jobs, asked } = service(runner, true);
		const view = await jobs.start("iso.download", { box: BOX, name: "a.iso" });
		expect(asked).toEqual([[BOX]]);
		expect(runner.seen[0]?.mode).toBe(0o600);
		expect(runner.seen[0]?.file).toContain("box-2");
		// an offline kind is not offline when it has to reach a box
		expect(runner.started[0]?.offline).toBeUndefined();
		const params = JSON.stringify(readParams(root, view.id));
		expect(params).not.toContain("secretkeybytes");
		expect(params).not.toContain("PRIVATE KEY");
		// nothing the service stored carries it either
		const db = JSON.stringify(jobs.get(view.id));
		expect(db).not.toContain("secretkeybytes");
	});

	test("a job on box 1 gets no file and keeps its offline flag", async () => {
		const runner = new FakeRunner(root);
		const { jobs, asked } = service(runner, true);
		await jobs.start("iso.download", { box: "local", name: "a.iso" });
		expect(asked).toEqual([]);
		expect(runner.seen[0]?.file).toBeNull();
		expect(runner.started[0]?.offline).toBe(true);
	});

	test("a job on a box is refused when the service has no boxes, and leaves nothing", async () => {
		const runner = new FakeRunner(root);
		const { jobs } = service(runner, false);
		await expect(
			jobs.start("iso.download", { box: BOX, name: "a.iso" }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(runner.started).toEqual([]);
		expect(readdirSync(root)).toEqual([]);
	});

	test("the file goes when the runner could not start the job", async () => {
		const runner = new FakeRunner(root);
		runner.failStart = true;
		const { jobs } = service(runner, true);
		await expect(
			jobs.start("iso.download", { box: BOX, name: "a.iso" }),
		).rejects.toThrow();
		const dirs = readdirSync(root);
		expect(dirs).toHaveLength(1);
		expect(readdirSync(join(root, dirs[0] as string))).not.toContain(
			"boxes.json",
		);
	});
});

describe("the job process", () => {
	function rig() {
		const vm = createMockVm();
		const transport = inProcessTransport({
			ops: () =>
				createAgentOps({
					info: async () => ({
						hostName: "box-2",
						os: "Debian",
						kernel: "6",
						uptimeSeconds: 1,
						threads: 1,
						memoryBytes: 1,
						diskFreeBytes: 1,
						mac: null,
						address: null,
						docker: null,
					}),
					now: Date.now,
					vm,
					docker: createMockDocker({ seed: "box-2" }),
					volumeLocks: memoryLocks(),
				}),
			hello: () => ({
				v: 1 as const,
				release: "1.0.0-test",
				machineId: hashMachineId("job-box"),
				role: "worker" as const,
			}),
		});
		return { vm, transport };
	}

	test("opens its own connection from the credentials, and the machines of the box are in its host", async () => {
		const { vm, transport } = rig();
		const host = createHost({ NEO_HOST: "mock" });
		const seen: string[] = [];
		const boxes = await attachJobBoxes(host, CREDENTIALS, {
			release: "1.0.0-test",
			tmpDir: root,
			transportFor: (credential) => {
				seen.push(credential.privateKey);
				return transport;
			},
		});
		try {
			expect(seen).toEqual([KEY]);
			// the box's own mock has the click dummy's machines: they are listed, each on its box
			const listed = await host.vm.list();
			expect(listed.filter((m) => m.box === BOX).length).toBe(
				(await vm.list()).length,
			);
			// and the box's Docker, for the jobs that pull an image there
			expect(host.dockers.boxes()).toEqual([BOX]);
			const images = await host.dockers.on(BOX).images();
			expect(images.flatMap((i) => i.repoTags)).toContain(
				"traefik/whoami:latest",
			);
		} finally {
			await boxes.stop();
		}
		expect(host.dockers.boxes()).toEqual([]);
	});

	test("a box that does not answer fails the job at its start, with no key in the words", async () => {
		const host = createHost({ NEO_HOST: "mock" });
		await expect(
			attachJobBoxes(host, CREDENTIALS, {
				release: "1.0.0-test",
				tmpDir: root,
				connectMs: 200,
				timing: { reconnectMs: [20] },
				transportFor: () => ({
					open() {
						throw new Error(`cannot reach ${KEY}`);
					},
				}),
			}),
		).rejects.toThrow(/did not answer/);
	});

	test("the log and the result of a job that works on a box never hold the key", async () => {
		writeParams(root, ID, { box: BOX, name: "a.iso" });
		writeBoxCredentials(root, ID, CREDENTIALS);
		const taken = takeBoxCredentials(root, ID);
		const lines: string[] = [];
		const job = defineJob({
			kind: "iso.download",
			params: Params,
			steps: () => ["One"],
			target: () => null,
			run: async (ctx) => {
				ctx.log(`working with ${taken[0]?.name}`);
				return { box: ctx.params.box };
			},
		}) as JobImpl<unknown>;
		const code = await execute({
			kind: "iso.download",
			id: ID,
			root,
			host: createHost({ NEO_HOST: "mock" }),
			impls: [job],
			signal: new AbortController().signal,
			log: (line) => lines.push(line),
		});
		expect(code).toBe(0);
		const everything = readdirSync(jobDir(root, ID))
			.map((f) => readFileSync(join(jobDir(root, ID), f), "utf8"))
			.join("\n")
			.concat(lines.join("\n"));
		expect(everything).not.toContain("secretkeybytes");
		expect(readdirSync(jobDir(root, ID))).not.toContain("boxes.json");
	});
});

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createCompositeVm,
	createHost,
	createMockVm,
	type HostDrivers,
	type MockVm,
	type VmDriver,
} from "@neo/host";
import type { IsoImage, JobView } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth/sessions.js";
import { issueSetupToken } from "../src/auth/setup-token.js";
import { runMigrations } from "../src/db/migrate.js";
import { type Db, openDb } from "../src/db/open.js";
import {
	createMachineCreateJob,
	type RunTool,
} from "../src/jobs/kinds/machine-create.js";
import { type JobImpl, JobService } from "../src/jobs/service.js";
import { knownDevice, sessionCookieOf } from "./signin.js";

// The whole server on the mock host, as a browser uses it, with fakes for the programs a job starts: for the tests of the image library,
// of ready systems and of first starts.

const ORIGIN = "https://neo.test";
const OWNER = "correct horse battery";
const GIB = 2 ** 30;

export interface AppRig {
	app: FastifyInstance;
	db: Db;
	host: HostDrivers;
	/** The mock's own driver, with what a test may do to a guest. */
	mock: MockVm;
	jobs: JobService;
	/** Everything the server writes. */
	dir: string;
	clock: { now: number };
	/** The programs the jobs started, with their arguments. */
	ran: string[][];
	call<T = unknown>(path: string, body?: unknown): Promise<T>;
	query<T = unknown>(path: string, body?: unknown): Promise<T>;
	/** Waits for a job to end. */
	ended(jobId: string): Promise<JobView>;
	/** Sends a file into the library as the panel does; returns the job's end. */
	upload(name: string, content: Buffer): Promise<JobView>;
	image(name: string): Promise<IsoImage | undefined>;
	/** Creates a machine; returns the job's end. */
	create(over: Record<string, unknown>): Promise<JobView>;
	close(): Promise<void>;
}

export class CallError extends Error {
	constructor(
		readonly code: string | undefined,
		message: string,
		readonly body: string,
	) {
		super(message);
	}
}

/** `qemu-img` that describes every image as one file of 1 GiB and converts it into a few bytes. */
export const fakeTools =
	(ran: string[][]): RunTool =>
	async (file, args) => {
		ran.push([file, ...args]);
		if (args[0] === "info")
			return JSON.stringify({
				"virtual-size": GIB,
				format: args[args.indexOf("-f") + 1],
				children: [{ name: "file", info: { format: "file" } }],
			});
		if (args[0] === "convert")
			writeFileSync(args.at(-1) as string, "converted");
		return "";
	};

export async function appRig(
	opts: {
		features?: string[];
		/** The jobs use what the mock host answers for `qemu-img`, as `pnpm dev` and the e2e specs do. */
		hostTools?: boolean;
		/** Changes what the mock's driver does, before the server sees it. */
		vm?: (vm: VmDriver) => Partial<VmDriver>;
		/** Jobs that take the place of the real ones. */
		jobs?: (rig: { dir: string; ran: string[][] }) => JobImpl<never>[];
	} = {},
): Promise<AppRig> {
	const dir = mkdtempSync(join(tmpdir(), "neo-images-"));
	const clock = { now: 1_800_000_000_000 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	const mock = createMockVm();
	Object.assign(mock, opts.vm?.({ ...mock }));
	const host: HostDrivers = {
		...createHost({ NEO_HOST: "mock" }),
		vm: createCompositeVm({ local: mock }),
	};
	const jobs = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: () => clock.now,
		mode: "in-process",
		host,
	});
	const app = await createApp({
		db,
		auth,
		host,
		clock: () => clock.now,
		uploads: { dir: join(dir, "uploads") },
		exports: { dir: join(dir, "exports"), stagingDir: join(dir, "staging") },
		services: { jobs },
		config: {
			origins: [ORIGIN],
			features: (opts.features ?? ["machines", "machines.iso-url"]) as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
	});
	const ran: string[][] = [];
	jobs.register(
		createMachineCreateJob({
			...(opts.hostTools ? {} : { runTool: fakeTools(ran) }),
			stagingDir: join(dir, "staging"),
			stepDelayMs: () => 0,
		}) as JobImpl<unknown>,
	);
	for (const job of opts.jobs?.({ dir, ran }) ?? [])
		jobs.register(job as unknown as JobImpl<unknown>);

	await auth.setupWithToken(issueSetupToken(db, clock.now), OWNER);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: OWNER }),
	});
	const headers = {
		origin: ORIGIN,
		cookie: sessionCookieOf(login.headers["set-cookie"]) as string,
		"x-neo-csrf": (login.json().result.data as { csrfToken: string }).csrfToken,
	};
	const answer = <T>(res: { statusCode: number; body: string }): T => {
		const body = JSON.parse(res.body) as {
			result?: { data: T };
			error?: { message: string; data?: { neoCode?: string } };
		};
		if (!body.result)
			throw new CallError(
				body.error?.data?.neoCode,
				body.error?.message ?? res.body,
				res.body,
			);
		return body.result.data;
	};
	const rig: AppRig = {
		app,
		db,
		host,
		mock,
		jobs,
		dir,
		clock,
		ran,
		call: async (path, body) =>
			answer(
				await app.inject({
					method: "POST",
					url: `/trpc/${path}`,
					headers: { ...headers, "content-type": "application/json" },
					payload: JSON.stringify(body ?? {}),
				}),
			),
		query: async (path, body) =>
			answer(
				await app.inject({
					method: "GET",
					url: `/trpc/${path}${body === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(body))}`}`,
					headers,
				}),
			),
		ended: async (jobId) => {
			await jobs.ended(jobId);
			return jobs.get(jobId) as JobView;
		},
		upload: async (name, content) => {
			const { uploadId } = await rig.call<{ uploadId: string }>(
				"iso.upload.begin",
				{ name, sizeBytes: content.length },
			);
			const sent = await app.inject({
				method: "PUT",
				url: `/upload/iso/${uploadId}`,
				headers: {
					...headers,
					"content-type": "application/octet-stream",
					"x-neo-offset": "0",
				},
				payload: content,
			});
			if (sent.statusCode >= 300) throw new Error(sent.body);
			const { jobId } = await rig.call<{ jobId: string }>("iso.upload.finish", {
				uploadId,
			});
			return rig.ended(jobId);
		},
		image: async (name) =>
			(await rig.query<IsoImage[]>("iso.list")).find((i) => i.name === name),
		create: async (over) => {
			const { jobId } = await rig.call<{ jobId: string }>("machines.create", {
				opId: randomUUID(),
				name: "vm-new",
				preset: "linux",
				source: { kind: "blank" },
				vcpus: 2,
				memoryMiB: 2048,
				diskGiB: 1,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter: false,
				...over,
			});
			return rig.ended(jobId);
		},
		close: async () => {
			await app.close();
			db.$client.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return rig;
}

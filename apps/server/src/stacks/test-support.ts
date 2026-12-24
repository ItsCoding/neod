import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createHost,
	type HostDrivers,
	type JobRunner,
	type JobSnapshot,
	type JobSpec,
} from "@neo/host";
import type { CreateStackInput } from "@neo/shared";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { execute } from "../jobs/entry.js";
import { createStackActionJob } from "../jobs/kinds/stack-action.js";
import { createStackDeleteJob } from "../jobs/kinds/stack-delete.js";
import { createStackDeployJob } from "../jobs/kinds/stack-deploy.js";
import { type JobImpl, JobService } from "../jobs/service.js";
import { SecretStore } from "../secrets/store.js";
import type { StackJobDeps } from "./job-deps.js";
import { StackService, type StackServiceOptions } from "./service.js";

export interface StackHarness {
	db: Db;
	host: HostDrivers;
	jobs: JobService;
	secrets: SecretStore;
	/** What the job kinds of the harness run with (a test may register more kinds over them). */
	jobDeps: StackJobDeps;
	service: StackService;
	/** Temporary roots: `projects` (/srv/stacks), `state` (/var/lib/neo/stacks), `jobs`, `tmp`. */
	dirs: {
		base: string;
		projects: string;
		state: string;
		jobs: string;
		tmp: string;
	};
	now: { value: number };
	/** The runner of the jobs (`runner` mode): its "units" outlive a restart of the server. */
	runner: JobRunner | undefined;
	close(): Promise<void>;
}

/**
 * A runner like the real one (the job runs apart from the job service, which learns that it ended from the status file
 * on its next poll), except that the "process" is this one: what `entry.js` does, `delayMs` later (tests only).
 */
class ExecutingRunner implements JobRunner {
	private readonly runs = new Map<
		string,
		{ done: boolean; controller: AbortController }
	>();
	constructor(
		private readonly o: {
			root: string;
			host: HostDrivers;
			impls: JobImpl<unknown>[];
			delayMs: number;
		},
	) {}

	async start(spec: JobSpec): Promise<void> {
		const kind = spec.argv.at(-2) as string;
		const run = { done: false, controller: new AbortController() };
		this.runs.set(spec.id, run);
		void new Promise((resolve) => setTimeout(resolve, this.o.delayMs))
			.then(() =>
				execute({
					kind,
					id: spec.id,
					root: this.o.root,
					host: this.o.host,
					impls: this.o.impls,
					signal: run.controller.signal,
					// the real runner sends what the job prints to the job's log file
					log: (line) =>
						appendFileSync(join(this.o.root, spec.id, "log"), `${line}\n`),
				}),
			)
			.finally(() => {
				run.done = true;
			});
	}

	async attach(id: string): Promise<JobSnapshot | null> {
		const run = this.runs.get(id);
		if (!run) return null;
		return {
			id,
			state: run.done ? "succeeded" : "running",
			progress: null,
			message: "",
		};
	}

	async cancel(id: string): Promise<void> {
		this.runs.get(id)?.controller.abort();
	}

	/** The unit dies without a word, as systemd would see a killed one: it is gone and wrote no status. */
	kill(id: string): void {
		this.runs.delete(id);
	}
}

/**
 * A stack service over the mock Docker driver, in-process jobs and temporary folders (tests only). `runner` gives it the
 * jobs of the real host instead: they run apart, `delayMs` after they were started, and end in the next poll of the job
 * service (call `await h.jobs.startup()` to start the poll).
 */
export function stackHarness(
	extra: Partial<
		Omit<StackServiceOptions, "db" | "docker" | "jobs" | "secrets">
	> & {
		kinds?: JobImpl<unknown>[];
		key?: Buffer | null;
		jobDeps?: Partial<StackJobDeps>;
		runner?: { delayMs: number };
		/**
		 * Where the harness's folder is made (default: the system's temporary folder). A test that hands a folder of the harness to
		 * the backup rules needs one outside `/tmp`, which a backup never reads and which is the temporary folder on Linux.
		 */
		tmpRoot?: string;
		/** A second server over the same database, folders and units (a restart). */
		over?: StackHarness;
		/** The folder of the stacks (default: one of the harness's own). One given is not made here. */
		projects?: string;
	} = {},
): StackHarness {
	const { over } = extra;
	const base =
		over?.dirs.base ??
		realpathSync(mkdtempSync(join(extra.tmpRoot ?? tmpdir(), "neo-stacks-")));
	const dirs = {
		base,
		projects: extra.projects ?? join(base, "projects"),
		state: join(base, "state"),
		jobs: join(base, "jobs"),
		tmp: join(base, "tmp"),
	};
	for (const d of [...(extra.projects ? [] : [dirs.projects]), dirs.state])
		mkdirSync(d, { recursive: true });
	const db = over?.db ?? openDb(":memory:");
	if (!over) runMigrations(db);
	const host = over?.host ?? createHost({ NEO_HOST: "mock" });
	const now = over?.now ?? { value: 1_800_000_000_000 };
	// what a job process of the runner knows (filled below)
	const impls: JobImpl<unknown>[] = [];
	const runner =
		over?.runner ??
		(extra.runner
			? new ExecutingRunner({
					root: dirs.jobs,
					host,
					impls,
					delayMs: extra.runner.delayMs,
				})
			: undefined);
	const jobs = new JobService({
		db,
		root: dirs.jobs,
		clock: () => now.value,
		mode: runner ? "runner" : "in-process",
		...(runner ? { runner, pollMs: 20 } : {}),
		// a test's job process shares this host, with its boxes attached: it needs no keys of its own
		boxes: { credentials: () => [] },
		host,
	});
	const secrets =
		over?.secrets ??
		new SecretStore(
			db,
			extra.key === null ? undefined : (extra.key ?? randomBytes(32)),
			() => now.value,
		);
	// What a job process builds from its environment, here the harness's own database and folders.
	const jobDeps: StackJobDeps = {
		db,
		secrets,
		roots: { projects: dirs.projects, state: dirs.state },
		proxySubnet: "172.30.0.0/16",
		lanSubnet: "172.29.0.0/16",
		lanIp: "192.168.1.50",
		clock: () => now.value,
		tmpDir: dirs.tmp,
		...extra.jobDeps,
	};
	impls.push(
		createStackDeleteJob(() => jobDeps) as JobImpl<unknown>,
		createStackDeployJob(() => jobDeps) as JobImpl<unknown>,
		createStackActionJob(() => jobDeps) as JobImpl<unknown>,
		...(extra.kinds ?? []),
	);
	for (const impl of impls) jobs.register(impl);
	const {
		kinds: _kinds,
		key: _key,
		jobDeps: _deps,
		runner: _runner,
		tmpRoot: _tmpRoot,
		over: _over,
		projects: _projects,
		...rest
	} = extra;
	const service = new StackService({
		db,
		docker: host.docker,
		jobs,
		secrets,
		roots: { projects: dirs.projects, state: dirs.state },
		clock: () => now.value,
		mode: "mock",
		tmpDir: dirs.tmp,
		directoryRoots: [dirs.base],
		...rest,
	});
	return {
		db,
		host,
		jobs,
		secrets,
		jobDeps,
		service,
		dirs,
		now,
		runner,
		async close() {
			service.stop();
			await jobs.stop();
			db.$client.close();
			rmSync(base, { recursive: true, force: true });
		},
	};
}

export const SIMPLE_COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n";

let counter = 0;
export const opId = (): string =>
	`00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

/** What the deploy dialog would show now as new: the keys of the check of the stack's saved file (`DeployInput.shown`). */
export async function shownBy(
	service: StackService,
	name: string,
): Promise<string[]> {
	const { text } = await service.composeGet(name);
	const check = await service.validate({ name, text });
	return (check.riskKeys ?? []).filter((k) => !check.allowed?.includes(k));
}

export function inlineInput(
	name: string,
	over: Partial<CreateStackInput> = {},
): CreateStackInput {
	return {
		opId: opId(),
		name,
		source: { kind: "inline" },
		compose: SIMPLE_COMPOSE,
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
		...over,
	} as CreateStackInput;
}

/** Polls until `check` is true, on elapsed time (not a count of tries). */
export async function waitFor(
	check: () => boolean | Promise<boolean>,
	what: string,
	timeoutMs = 10_000,
): Promise<void> {
	const start = Date.now();
	while (!(await check())) {
		if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

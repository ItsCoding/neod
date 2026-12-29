import { existsSync } from "node:fs";
import type { Db } from "../db/open.js";
import { openDb } from "../db/open.js";
import { mockGitCompose, mockGitPrepare, mockGitRestore } from "../git/mock.js";
import { createGitPrepare, createGitRestore } from "../git/prepare.js";
import { loadKeyFile } from "../secrets/keyfile.js";
import { SecretStore } from "../secrets/store.js";
import type { StackFiles } from "./files-snapshot.js";
import type { StackLayout, StackRoots } from "./layout.js";
import type { StackRow } from "./store.js";

/** What the git source (3.4) gives a deploy job: the checkout of the commit it deploys. */
export type GitPrepare = (
	stack: StackRow,
	ctx: { log(line: string): void; signal: AbortSignal },
	/** `keep`: the commit a stop of this deploy puts back; it must be in the object store before the checkout (G1-7 I-16). */
	target: { commit?: string | null; keep?: string | null },
) => Promise<{ commit: string }>;

/**
 * G1-6 C-5: a deploy of a git stack that stops before its model is the deployed one puts the project folder back to
 * `commit` (the deployed revision's), or to no tracked files when none was deployed yet.
 */
export type GitRestore = (
	stack: StackRow,
	ctx: { log(line: string): void },
	commit: string | null,
) => Promise<void>;

/** What the stack jobs (`stack.deploy`, `stack.action`) work with. A job process builds them from its environment. */
export interface StackJobDeps {
	db: Db;
	secrets: SecretStore;
	roots: StackRoots;
	/** `NEO_DOCKER_PROXY_SUBNET`, `NEO_DOCKER_LAN_SUBNET` and `NEO_LAN_IP` (the address plan). */
	proxySubnet: string;
	lanSubnet: string;
	/** `NEO_DOCKER_POOL`, Docker's default address pool (compose policy only). */
	dockerPool?: string;
	lanIp: string;
	clock(): number;
	/** Private folders of a deploy (default: the OS temporary directory, `PrivateTmp` in the unit). */
	tmpDir?: string;
	git?: GitPrepare;
	gitRestore?: GitRestore;
	/** Tests only: runs after the check and before the model is written for the start (where a concurrent deploy fits in). */
	afterCheck?: (stack: string) => Promise<void> | void;
	/** The stack files' snapshots (default: the repositories under `roots.state`). Tests replace it. */
	files?: StackFiles;
	/** Tests only: the cap of a snapshot, in bytes (default `STACK_FILES.SNAPSHOT_MAX_BYTES`). */
	filesMaxBytes?: number;
	/** The snapshots of the image projects' files (default: the repositories under `<roots.state>/.images`). Tests replace it. */
	imageFiles?: StackFiles;
}

export type { StackLayout };

let cached: { dbPath: string; deps: StackJobDeps } | undefined;

/**
 * The deps of a job process: the same database file and key file as the server (a job process does not see `neo.env`,
 * so `JobService` hands these variables down), opened once and kept for the life of the process. A test that starts a second app over
 * another database gets that one.
 */
export function envJobDeps(
	env: Record<string, string | undefined> = process.env,
): StackJobDeps {
	const dbPath = env.NEO_DB ?? "/var/lib/neo/neo.db";
	if (cached?.dbPath === dbPath) return cached.deps;
	const keyPath = env.NEO_SECRET_KEY ?? "/var/lib/neo/secret.key";
	const db = openDb(dbPath);
	const key = existsSync(keyPath) ? loadKeyFile(keyPath) : undefined;
	const secrets = new SecretStore(db, key, Date.now);
	const roots = {
		projects: env.NEO_STACKS_ROOT ?? "/srv/stacks",
		state: env.NEO_STACKS_STATE ?? "/var/lib/neo/stacks",
	};
	const mock = mockGitCompose(env);
	const deps: StackJobDeps = {
		db,
		secrets,
		roots,
		proxySubnet: env.NEO_DOCKER_PROXY_SUBNET ?? "172.30.0.0/16",
		lanSubnet: env.NEO_DOCKER_LAN_SUBNET ?? "172.29.0.0/16",
		...(env.NEO_DOCKER_POOL ? { dockerPool: env.NEO_DOCKER_POOL } : {}),
		lanIp: env.NEO_LAN_IP ?? "",
		clock: Date.now,
		git: mock
			? mockGitPrepare(roots, mock)
			: createGitPrepare({ db, secrets, roots, clock: Date.now }),
		gitRestore: mock ? mockGitRestore(roots) : createGitRestore({ roots }),
	};
	cached = { dbPath, deps };
	return deps;
}

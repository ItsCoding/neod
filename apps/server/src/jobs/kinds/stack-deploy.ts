import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ComposeModel, DockerDriver } from "@neo/host";
import {
	DeployTrigger,
	isLocalImageRef,
	NeoError,
	NormalisedAbsolutePath,
	RiskCode,
	StackId,
	StackName,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { writeAudit } from "../../auth/audit.js";
import { publicHostname } from "../../db/schema.js";
import { Registries, registryLogins } from "../../docker/registries.js";
import { publishedServices } from "../../publishing/routes.js";
import { analyzeCompose, externalInventory } from "../../stacks/analyze.js";
import {
	readTextOrNull,
	sha256Hex,
	writeComposeFile,
	writeFileAtomic,
} from "../../stacks/compose-file.js";
import { type EnvHost, StackEnv } from "../../stacks/env.js";
import { protectedPaths } from "../../stacks/files-protect.js";
import { bindExclusions, bindSourcesOf } from "../../stacks/files-set.js";
import { StackFiles } from "../../stacks/files-snapshot.js";
import { deployedFootprints } from "../../stacks/footprint.js";
import { runHook } from "../../stacks/hooks.js";
import { LanSubnets, ProxyIpam } from "../../stacks/ipam.js";
import { envJobDeps, type StackJobDeps } from "../../stacks/job-deps.js";
import { composeProjectOf, stackLayout } from "../../stacks/layout.js";
import {
	nasMountError,
	panelHomeVerdict,
	panelMountsOf,
	panelSourceProblem,
	readNeoMounts,
} from "../../stacks/mounts.js";
import { buildOverride, PROXY_NETWORK } from "../../stacks/override.js";
import { finishRevision, pinsOf } from "../../stacks/revisions.js";
import {
	acknowledgeable,
	approvalToken,
	codesOf,
	crossKeys,
	newRisks,
	policyFrom,
	riskKey,
} from "../../stacks/risk.js";
import { StackStore } from "../../stacks/store.js";
import { ValueRedactor } from "../redact.js";
import { defineJob } from "../service.js";
import { unpausePaused } from "./unpause.js";

export const StackDeployParams = z.object({
	stack: StackName,
	stackId: StackId,
	rev: z.number().int().positive(),
	trigger: DeployTrigger,
	/** For a rollback: the revision whose files and images are deployed again. */
	fromRev: z.number().int().nonnegative().optional(),
	acknowledge: z.array(RiskCode).max(20),
	/** Trigger `approval`: the token of the waiting approval the owner looked at (commit, compose text, flags). */
	approvalToken: z.string().max(100).optional(),
	/** Judge the flags like a webhook deploy (anything new waits for the owner), whatever the trigger. */
	gateDetails: z.boolean().optional(),
	/** `down` first: the LAN access or a subnet changed, and Compose does not change a network in place. */
	recreateNetworks: z.boolean(),
	sourceKind: z.enum(["inline", "directory", "git"]),
	projectDir: NormalisedAbsolutePath,
	/** The unit may write the project folder: it is neo's own (inline, git), or a hook may need it. */
	writeProject: z.boolean(),
	/** The shares of the NAS pool as the server sees them (the job judges `/mnt/neo/...` binds with them). */
	nasMounts: z
		.array(
			z.object({
				name: z.string().max(100),
				path: NormalisedAbsolutePath,
				mounted: z.boolean(),
				/** NG: absent (a job queued by an older server) means read-write, so the share root stays refused. */
				readOnly: z.boolean().optional(),
			}),
		)
		.max(200),
	/**
	 * The look at every path of the stack in the login user's home folder, made by the server through the file helper (the job
	 * unit is shut out of /home). A home path with no verdict here is refused. Absent: no home folder is known.
	 */
	home: z
		.object({
			folder: NormalisedAbsolutePath,
			verdicts: z
				.record(
					z.string().max(4096),
					z.object({
						problem: z.string().max(500).nullable(),
						exists: z.boolean(),
					}),
				)
				.refine((all) => Object.keys(all).length <= 500, "too many paths"),
		})
		.optional(),
	/**
	 * The file helper did not answer when the server looked for the home folder: nobody can say where it is, so the job
	 * refuses every path of the stack in /home (fail closed). Absent with no `home`: the host has no home folder.
	 */
	homeDown: z.boolean().optional(),
});
export type StackDeployParams = z.infer<typeof StackDeployParams>;

const STEPS = [
	"Prepare source",
	"Validate",
	"Write files",
	"Pull images",
	"Snapshot files",
	"Build",
	"Start",
	"Verify",
] as const;
const [PREPARE, VALIDATE, WRITE, PULL, SNAPSHOT, BUILD, START, VERIFY] = [
	0, 1, 2, 3, 4, 5, 6, 7,
];
/** The lines of "Not versioned (symlink)" a deploy's log has before it only counts the rest. */
const MAX_LINK_LINES = 50;

const AUTO_TRIGGERS: DeployTrigger[] = ["webhook", "poll", "image-update"];
const MAX_NOTE = 500;
/** A full git commit id (SHA-1 or SHA-256). */
const COMMIT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** The line of Compose's output that says why `up` failed (an unhealthy container first), or null. */
export function whyItFailed(lines: string[]): string | null {
	const newest = [...lines].reverse();
	const pick = (pattern: RegExp) => newest.find((l) => pattern.test(l));
	const line =
		pick(/unhealthy/i) ??
		pick(
			/dependency failed|exited \(|exit code|no such|not found|denied|invalid|bind/i,
		) ??
		pick(/\b(error|failed)\b/i);
	return line ? line.trim().slice(0, 300) : null;
}

/** The last lines of the containers that did not come up, appended to the job's log. */
async function logTails(
	docker: DockerDriver,
	project: string,
	log: (line: string) => void,
): Promise<void> {
	try {
		for (const c of await docker.containers({ project, all: true })) {
			if (c.state === "running" && c.health !== "unhealthy") continue;
			log(`--- last log lines of ${c.name} (${c.state}) ---`);
			const tail = docker.logs([c.id], { tail: 20, follow: false }, (line) =>
				log(line.text),
			);
			await tail.done;
		}
	} catch {
		// the log is a help, not a requirement
	}
}

/** The ids of the project's containers, or null when Docker cannot be asked. */
async function containerIds(
	docker: DockerDriver,
	project: string,
): Promise<Set<string> | null> {
	try {
		return new Set(
			(await docker.containers({ project, all: true })).map((c) => c.id),
		);
	} catch {
		return null;
	}
}

/**
 * G1-7 I-15, G1-8 I-17: whether a failed `up` made any container of the project, told by an id that was not there
 * before `up` (a label such as Compose's `config_files` is left on containers by every earlier deploy, so it cannot
 * tell). When Docker cannot be asked, it is taken as yes: the folder then keeps the new commit, which passed the gate.
 */
async function upMadeContainers(
	docker: DockerDriver,
	project: string,
	before: Set<string> | null,
): Promise<boolean> {
	const after = await containerIds(docker, project);
	if (!before || !after) return true;
	for (const id of after) if (!before.has(id)) return true;
	return false;
}

/**
 * The deploy of one revision, in the job process: source, validation (policy and risk), files, pull, start, verify.
 * Every line goes through a redactor that has learned the stack's secret values; secrets reach Compose only through
 * `secrets.env` (0600) and never through argv, params or the revision. The revision row is settled here, so a neo that
 * restarts while the unit runs loses nothing; the server settles it only when this process died first.
 */
export function createStackDeployJob(getDeps: () => StackJobDeps) {
	return defineJob({
		kind: "stack.deploy",
		params: StackDeployParams,
		steps: () => [...STEPS],
		target: (p) => p.stack,
		readWritePaths: (p) => (p.writeProject ? [p.projectDir] : []),
		async run(ctx) {
			const deps = getDeps();
			const p = ctx.params;
			const store = new StackStore(deps.db);
			const files =
				deps.files ??
				new StackFiles({ stateRoot: deps.roots.state, clock: deps.clock });
			const row = store.byId(p.stackId);
			if (!row || row.name !== p.stack)
				throw new Error("the stack does not exist any more");
			const revision = store.revision(row.id, p.rev);
			if (!revision) throw new Error(`revision ${p.rev} does not exist`);
			const layout = stackLayout(deps.roots, row);
			const docker = ctx.host.docker;
			const compose = docker.compose;
			const redactor = new ValueRedactor();
			const log = (line: string) => ctx.log(redactor.apply(line));
			const started = deps.clock();
			// Replaced when the checked model is frozen (step 3): pull, start and verify all run from that.
			let project = composeProjectOf(row.name, layout);

			const envHost: EnvHost = {
				require: () => row,
				layoutOf: () => layout,
				variables: async () => [],
				changed: () => {},
			};
			const env = new StackEnv(
				deps.db,
				store,
				deps.secrets,
				envHost,
				deps.clock,
			);
			// From the first line on: the stored log is read for as long as the stack lives, so no value may get in before the
			// files are written.
			redactor.learn(env.secretValues(row));
			const tmpBase = deps.tmpDir ?? tmpdir();
			mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
			const work = mkdtempSync(join(tmpBase, "neo-deploy-"));
			let step = PREPARE;
			let riskKeys: string[] = [];
			const begin = (index: number, message: string) => {
				step = index;
				ctx.step(index, "running");
				ctx.progress(Math.round((index / STEPS.length) * 100), message);
			};
			const end = (index: number) => ctx.step(index, "done");
			const settle = (outcome: Parameters<typeof finishRevision>[3]) =>
				finishRevision(store, row, p.rev, outcome, deps.clock());
			// G1-6 C-5: a git stack is checked out in its project folder, where the running containers' binds point, before
			// the gate has judged the commit. A deploy that stops before its model became the deployed one (approval,
			// INVALID, CONFLICT, a failed pull, hook or `up`) puts the folder back to the deployed commit, so a later start
			// of the old containers never mounts what nobody approved. After the renames the new model is what runs
			// (note 14), and its commit stays.
			// G1-7 I-15: "the deployed commit" is the commit the running containers were made from (`running.commit`,
			// written at the renames and after a failed `up` that recreated containers); the deployed revision's commit
			// only for a stack deployed before that file existed.
			// G1-8 m-28: a `running.next.commit` left by a crash at the renames counts once the new model was renamed in.
			// Final review m-32: only a full commit id is promoted; an empty or torn file (a crash while it was written) is dropped and
			// the commit on record stays.
			if (existsSync(layout.runningCommitNext)) {
				if (existsSync(layout.frozenNext))
					rmSync(layout.runningCommitNext, { force: true });
				else if (
					COMMIT_ID.test(readTextOrNull(layout.runningCommitNext)?.trim() ?? "")
				)
					renameSync(layout.runningCommitNext, layout.runningCommit);
				else rmSync(layout.runningCommitNext, { force: true });
			}
			// the views of an earlier deploy that never became the deployed one
			rmSync(layout.deployedNext, { force: true });
			rmSync(layout.deployedOverrideNext, { force: true });
			const recorded = readTextOrNull(layout.runningCommit)?.trim() ?? "";
			let putBackTo: string | null =
				row.source.kind !== "git"
					? null
					: COMMIT_ID.test(recorded)
						? recorded
						: row.deployedRev !== null
							? (store.revision(row.id, row.deployedRev)?.commit ?? null)
							: null;
			const recordRunning = (id: string | null) => {
				if (row.source.kind !== "git" || !id) return;
				writeFileAtomic(layout.runningCommit, `${id}\n`, { mode: 0o600 });
				putBackTo = id;
			};
			let swapped = false;
			const putBack = async (): Promise<string | null> => {
				if (row.source.kind !== "git" || swapped || !deps.gitRestore)
					return null;
				try {
					await deps.gitRestore(row, { log }, putBackTo);
					return null;
				} catch (error) {
					const message = `the project folder could not be put back: ${messageOf(error)}`;
					log(message);
					return message;
				}
			};

			try {
				// ---- 1. prepare the source ----
				begin(PREPARE, "Preparing the source");
				let commit = revision.commit;
				if (row.source.kind === "inline") {
					// A rollback puts the files back first: a restore that fails fails the deploy before compose or env are touched.
					if (p.trigger === "rollback" && p.fromRev !== undefined) {
						const target =
							store.revision(row.id, p.fromRev)?.filesCommit ?? null;
						if (target === null) {
							log(
								`Files are left as they are: r${p.fromRev} has no file snapshot`,
							);
						} else {
							try {
								// I-1: what any revision that may be running binds is left alone, snapshot or not
								const live = await protectedPaths({
									files,
									store,
									db: deps.db,
									row,
									layout,
									targetRev: p.fromRev,
								});
								const done = await files.restore({
									id: row.id,
									dir: layout.projectDir,
									rev: p.fromRev,
									targetCommit: target,
									currentExclude: live,
								});
								log(`Restored ${done.restored} files, deleted ${done.deleted}`);
								// the router wrote the row with the owner; this one has the numbers (paths are not in it)
								writeAudit(deps.db, deps.clock(), {
									action: "stack.rollback.files",
									target: `${row.name} r${p.rev} from r${p.fromRev}`,
									detail: {
										filesRestored: done.restored,
										filesDeleted: done.deleted,
										preRollback: done.preRollback,
									},
								});
							} catch (error) {
								writeAudit(deps.db, deps.clock(), {
									action: "stack.rollback.files.failed",
									target: `${row.name} r${p.rev} from r${p.fromRev}`,
									detail: { reason: messageOf(error).slice(0, 300) },
								});
								throw error;
							}
						}
					}
					writeComposeFile(layout.composeFile, revision.composeText);
				} else if (row.source.kind === "directory") {
					const text = readTextOrNull(layout.composeFile);
					if (text === null)
						throw new Error(`${layout.composeFile} does not exist any more`);
					if (sha256Hex(text) !== revision.composeSha256)
						store.updateRevision(row.id, p.rev, {
							composeText: text,
							composeSha256: sha256Hex(text),
						});
				} else {
					if (!deps.git)
						throw new Error("this host cannot fetch git stacks yet");
					commit = (
						await deps.git(
							row,
							{ log, signal: ctx.signal },
							{ commit: revision.commit, keep: putBackTo },
						)
					).commit;
					const text = readTextOrNull(layout.composeFile);
					if (text === null)
						throw new Error("the compose file is not in the checkout");
					store.updateRevision(row.id, p.rev, {
						commit,
						composeText: text,
						composeSha256: sha256Hex(text),
					});
				}
				end(PREPARE);

				// ---- 2. validate: policy, risk, approval ----
				begin(VALIDATE, "Checking the compose file");
				const probe = env.materialise(row, {
					dir: work,
					plain: revision.envPlain,
				});
				redactor.learn(probe.secretValues);
				// The project's `.env` is read once, into the state folder; the check and the start both use that copy
				// (a container with a writable project folder cannot change it in between).
				writeFileAtomic(
					layout.frozenEnvNext,
					readTextOrNull(layout.dotEnv) ?? "",
					{
						mode: 0o600,
					},
				);
				const checkProject = {
					name: row.name,
					directory: layout.composeDir,
					files: [layout.composeFile],
					envFiles: [layout.frozenEnvNext, probe.stackEnv, probe.secretsEnv],
				};
				const raw = (await compose.config(checkProject, { interpolate: false }))
					.model;
				const resolved = await compose.config(checkProject, {
					interpolate: true,
				});
				const model: ComposeModel = resolved.model;
				// The panel mounts are read once: the check, the re-check and the override all use this list.
				const neoMounts = readNeoMounts(deps.db, row.id);
				const mine = neoMounts
					.filter((m) => m.kind === "bind" || m.kind === "nas")
					.map((m) => ({
						service: m.service,
						source: m.source,
						readOnly: m.readOnly,
					}));
				for (const m of mine) {
					// a folder in the home was looked at by the server; the job cannot see it and does not try
					const home = panelHomeVerdict(m.source, p.home);
					const problem =
						home === null
							? panelSourceProblem(m.source)
							: home === "ok"
								? null
								: home;
					if (problem) throw new NeoError("INVALID", problem);
				}
				const panelOf = (stackId: string) =>
					stackId === row.id ? mine : panelMountsOf(deps.db, stackId);
				const footprints = (skipOwnNext: boolean) =>
					deployedFootprints(store, deps.roots, row, {
						panelOf,
						volumes: () => docker.volumes(),
						skipOwnNext,
					});
				// fail closed: an external network or volume that cannot be looked at is not joined
				const existing = await externalInventory(model, docker);
				const analysis = analyzeCompose(model, {
					projectDir: layout.projectDir,
					baseDir: layout.composeDir,
					nasMounts: p.nasMounts,
					warnings: resolved.warnings,
					rawModel: raw,
					composeFile: {
						path: layout.composeFile,
						base: dirname(layout.composeFile),
					},
					existing,
					strictExternal: true,
					others: await footprints(false),
					panel: mine,
					home: p.home ?? null,
					homeDown: p.homeDown === true,
					strictHome: true,
					policy: policyFrom({
						projects: deps.roots.projects,
						proxySubnet: deps.proxySubnet,
						lanSubnet: deps.lanSubnet,
						dockerPool: deps.dockerPool,
					}),
				});
				const failure = analysis.issues.find((i) => i.severity === "error");
				if (failure)
					throw new NeoError(
						"INVALID",
						failure.code === "refused-path"
							? `refused: ${failure.message}`
							: failure.message,
					);
				const flags = acknowledgeable(analysis.risks);
				// What a flag is about (the path, the capability list, the service) decides, not only its code.
				riskKeys = analysis.flags
					.filter((f) => f.code !== "published_ports")
					.map(riskKey);
				const token = approvalToken(
					commit ?? null,
					store.revision(row.id, p.rev)?.composeSha256 ??
						revision.composeSha256,
					riskKeys,
				);
				if (AUTO_TRIGGERS.includes(p.trigger) || p.gateDetails) {
					const deployed =
						row.deployedRev === null
							? []
							: (store.revision(row.id, row.deployedRev)?.riskKeys ?? []);
					const added = newRisks(riskKeys, deployed);
					if (added.length > 0) {
						let note = `needs approval: ${codesOf(added).join(", ")}`;
						log(`not deployed: ${note}`);
						for (const key of added) log(`  new: ${key}`);
						const notBack = await putBack();
						if (notBack) note = `${note}; ${notBack}`.slice(0, MAX_NOTE);
						store.update(
							row.id,
							{
								approval: {
									commit: commit ?? null,
									risks: codesOf(added),
									details: added,
									token,
									at: deps.clock(),
								},
							},
							deps.clock(),
						);
						settle({
							result: "needs-approval",
							risks: flags,
							riskKeys,
							note,
							commit,
						});
						end(VALIDATE);
						ctx.progress(100, "Waiting for your approval");
						return {
							rev: p.rev,
							result: "needs-approval",
							risks: flags,
							riskKeys,
							note,
						};
					}
				} else {
					// The owner approved one revision (commit, compose text and flags); anything else is a new look.
					if (p.trigger === "approval" && p.approvalToken !== token)
						throw new NeoError(
							"INVALID",
							"the revision changed since you looked at it; review it again",
						);
					const missing = flags.filter((f) => !p.acknowledge.includes(f));
					if (missing.length > 0)
						throw new NeoError("INVALID", `acknowledge ${missing.join(", ")}`);
				}
				end(VALIDATE);

				// ---- 3. write files ----
				begin(WRITE, "Writing the files");
				// C-3: what was just checked is what runs. The model goes to a file only neo can write and Compose is
				// pointed at that file, so a container with a writable mount of the project folder cannot rewrite
				// `compose.yaml`, `.env` or an included file between the check and the start.
				// It is written under a temporary name, with its override, and renamed once `up` has worked: a deploy that
				// fails leaves the files of the last good one, which is what the actions (`start`, `up`) go on running.
				await deps.afterCheck?.(row.name);
				writeFileAtomic(layout.frozenNext, JSON.stringify(model), {
					mode: 0o600,
				});
				// G1-4 I-11: stacks are queued one by one, not across each other, and this check was made minutes ago. Written
				// first, read now: of two deploys in flight at least one sees the other's model here. Anything that was not in
				// the set judged at Validate stops the deploy; the next one compares with the model written above.
				const fresh = crossKeys(
					model,
					{ root: layout.projectDir, base: layout.composeDir },
					await footprints(true),
					mine,
					existing,
				).filter((key) => !riskKeys.includes(key));
				if (fresh.length > 0)
					throw new NeoError(
						"CONFLICT",
						`another stack changed while this one was being checked (${fresh.map((k) => k.split("|").slice(2).join("|")).join("; ")}); deploy again`,
					);
				project = {
					...composeProjectOf(row.name, layout, () => false),
					files: [layout.frozenNext, layout.overrideNext],
					envFiles: [layout.frozenEnvNext, layout.stackEnv, layout.secretsEnv],
				};
				// The first line of the log is the exact command, so the owner can run it by hand.
				log(compose.commandLine(project, "up"));
				// The published services are those of the enabled internal names (rows of `stack_exposure`) and public names.
				const internalServices = publishedServices(deps.db, row.id);
				const missingService = internalServices.find(
					(service) => !model.services[service],
				);
				if (missingService)
					throw new Error(
						`the published service ${missingService} is not in the compose file`,
					);
				// 3.12: a service with a public hostname needs its fixed neo-proxy address too (the tunnel server's upstream).
				// A hostname whose service is no longer in the compose file is skipped here and stays listed, so the owner sees it.
				const publicServices = deps.db
					.select()
					.from(publicHostname)
					.where(eq(publicHostname.stackId, row.id))
					.all()
					.filter((h) => h.enabled && h.service && model.services[h.service])
					.map((h) => h.service as string);
				const proxy = new ProxyIpam(deps.db, deps.proxySubnet);
				const served = [...new Set([...internalServices, ...publicServices])];
				// The dev server of an app is on a network of its own, not on neo-proxy (its address was given by the app builder):
				// it gets no neo-proxy address from the override, and its address is kept.
				const ownNetwork = new Set(
					served.filter((service) => proxy.isExternal(row.id, service)),
				);
				const published = served
					.filter((service) => !ownNetwork.has(service))
					.map((service) => ({ service }));
				const lan = new LanSubnets(deps.db, deps.lanSubnet);
				// The mounts added in the panel (3.18). The server refused a NAS share that is down before this job started;
				// the job looks at the shares it was told about once more, so a share that went away in between never
				// becomes an empty local directory (the override also writes NAS folders with create_host_path false).
				const nasDown = nasMountError(
					neoMounts,
					p.nasMounts.map((s) => ({
						name: s.name,
						mounted: s.mounted,
						readOnly: s.readOnly === true,
					})),
				);
				if (nasDown) throw new NeoError("CONFLICT", nasDown);
				const built = buildOverride({
					model,
					stackId: row.id,
					stackName: row.name,
					published,
					direct: row.direct,
					otherDirectPorts: store
						.list()
						.filter((s) => s.id !== row.id && s.direct)
						.map((s) => s.direct?.hostPort ?? 0),
					lanIp: deps.lanIp,
					lanAccess: row.lanAccess,
					ipFor: (service) => proxy.ipFor(row.id, service),
					subnetFor: (network) => lan.subnetFor(row.id, network),
					restartPolicy: row.restartPolicy,
					limits: row.limits,
					mounts: neoMounts,
					home: p.home?.folder ?? null,
					pins: p.trigger === "rollback" ? pinsOf(revision.images) : {},
				});
				const bad = built.issues.find((i) => i.severity === "error");
				if (bad) throw new NeoError("INVALID", bad.message);
				// Addresses and subnets the stack no longer needs go back to the pool.
				const keep = new Set([
					...published.map((s) => s.service),
					...ownNetwork,
				]);
				// An address on a network of its own (the dev server of an app) is not given back here, also when its name is switched
				// off: it would come back on neo-proxy at the next publish. It goes when the stack is deleted.
				for (const held of proxy.forStack(row.id))
					if (
						!keep.has(held.service) &&
						!proxy.isExternal(row.id, held.service)
					)
						proxy.release(row.id, held.service);
				if (!row.lanAccess) lan.release(row.id);
				const written = env.materialise(row, { plain: revision.envPlain });
				redactor.learn(written.secretValues);
				writeFileAtomic(layout.overrideNext, built.yaml, { mode: 0o600 });
				// shown in place of the override, with the values that are secret now: a later change of one must not bring
				// the old value back into view
				writeFileAtomic(
					layout.deployedOverrideNext,
					redactor.apply(built.yaml),
					{ mode: 0o600 },
				);
				// "What gets deployed": the merged text is made now, without any value filled in (`frozen.json` holds them
				// all and is never shown). It is a view only, so a Compose that cannot make it does not stop the deploy.
				try {
					const merged = await compose.mergedText({
						name: row.name,
						directory: layout.composeDir,
						files: [layout.composeFile, layout.overrideNext],
						envFiles: [
							layout.frozenEnvNext,
							layout.stackEnv,
							layout.secretsEnv,
						],
					});
					writeFileAtomic(layout.deployedNext, redactor.apply(merged), {
						mode: 0o600,
					});
				} catch (error) {
					log(
						`The merged view of this deploy could not be made: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				const pre = row.hooks.pre.trim();
				if (pre !== "") {
					log("running the pre-deploy hook");
					const hook = await runHook(row.hooks.pre, {
						cwd: layout.projectDir,
						stack: row.name,
						revision: p.rev,
						onLine: log,
						signal: ctx.signal,
					});
					if (hook.aborted) throw new Error("cancelled");
					if (hook.code !== 0)
						throw new Error(
							hook.timedOut
								? "the pre-deploy hook timed out"
								: `the pre-deploy hook failed (exit ${hook.code})`,
						);
				}
				end(WRITE);

				// ---- 4. pull ----
				const hasBuild = Object.values(model.services).some(
					(s) => (s as Record<string, unknown>).build !== undefined,
				);
				begin(PULL, "Pulling images");
				// Stored registry logins for the images of this stack: handed to the pull as a one-call config folder
				// (never argv, never the job's log), and learned by the redactor.
				const logins = registryLogins(
					new Registries(deps.db, deps.secrets, deps.clock),
					Object.values(model.services).map((s) =>
						typeof (s as Record<string, unknown>).image === "string"
							? ((s as Record<string, unknown>).image as string)
							: "",
					),
				);
				redactor.learn(logins.map((l) => l.password));
				// A `local/` image is built by neo: Docker would read it as a Docker Hub name, so it is never pulled. A missing
				// one fails `up` with Docker's own message.
				const modelServices = Object.entries(model.services);
				const toPull = modelServices
					.filter(([, s]) => {
						const image = (s as Record<string, unknown>).image;
						return !(typeof image === "string" && isLocalImageRef(image));
					})
					.map(([name]) => name);
				const skipped = modelServices.length - toPull.length;
				try {
					if (toPull.length === 0) {
						log("Local images are used as they are: nothing to pull");
					} else {
						if (skipped > 0)
							log(
								`Local images are used as they are: pulling ${toPull.length} of ${modelServices.length} services`,
							);
						await compose.pull(project, {
							onLine: log,
							signal: ctx.signal,
							...(logins.length > 0 ? { auth: logins } : {}),
							...(skipped > 0 ? { services: toPull } : {}),
						});
					}
				} catch (error) {
					if (ctx.signal.aborted || !hasBuild) throw error;
					log(
						`the pull failed, a service here is built instead: ${messageOf(error)}`,
					);
				}
				end(PULL);

				// ---- 4b. snapshot the stack's files (an inline stack's folder is the owner's own files) ----
				// A snapshot never fails a deploy: what cannot be saved is logged and noted on the revision.
				begin(SNAPSHOT, "Saving the files");
				if (row.source.kind !== "inline") {
					log("Files are not versioned for this kind of stack");
				} else {
					try {
						const kept = store.revisions(row.id, 1000);
						// refs of revisions that were pruned at the end of the last deploy go now
						await files
							.prune({ id: row.id, keepRevs: kept.map((r) => r.rev) })
							.catch((error) =>
								log(
									`Stack files: old snapshots could not be dropped: ${messageOf(error)}`,
								),
							);
						const snap = await files.snapshot({
							id: row.id,
							dir: layout.projectDir,
							rev: p.rev,
							excludePaths: bindExclusions(layout.projectDir, [
								...bindSourcesOf(model),
								...mine.map((m) => m.source),
							]),
							previousCommit:
								kept.find((r) => r.rev < p.rev && r.filesCommit !== null)
									?.filesCommit ?? null,
							...(deps.filesMaxBytes === undefined
								? {}
								: { rules: { maxBytes: deps.filesMaxBytes } }),
						});
						if (snap.commit !== null) {
							store.updateRevision(row.id, p.rev, {
								filesCommit: snap.commit,
								filesChanged: snap.changed,
								filesNote: null,
							});
							log(`Stack files: ${snap.changed?.total ?? 0} changed`);
							for (const path of snap.notVersioned.slice(0, MAX_LINK_LINES))
								log(`Not versioned (symlink): ${path}`);
							if (snap.notVersioned.length > MAX_LINK_LINES)
								log(
									`Not versioned (symlink): and ${snap.notVersioned.length - MAX_LINK_LINES} more`,
								);
						} else {
							const reason = snap.note ?? "the files could not be saved";
							log(`Stack files not versioned: ${reason}`);
							store.updateRevision(row.id, p.rev, {
								filesNote: reason.slice(0, MAX_NOTE),
							});
						}
					} catch (error) {
						const reason = messageOf(error);
						log(`Stack files not versioned: ${reason}`);
						store.updateRevision(row.id, p.rev, {
							filesNote: reason.slice(0, MAX_NOTE),
						});
					}
				}
				end(SNAPSHOT);

				// ---- 5. build (done by `up --build`) ----
				begin(BUILD, hasBuild ? "Building images" : "Nothing to build");
				if (hasBuild)
					log("images with a build section are built as the stack starts");
				end(BUILD);

				// ---- 6. start ----
				begin(START, "Starting the stack");
				if (p.recreateNetworks) {
					log("the networks change: taking the stack down first");
					await compose.down(project, {
						volumes: false,
						onLine: log,
						signal: ctx.signal,
					});
				}
				const recent: string[] = [];
				const before =
					row.source.kind === "git"
						? await containerIds(docker, row.name)
						: null;
				try {
					await unpausePaused(compose, project, log);
					await compose.up(project, {
						pull: "never",
						build: hasBuild,
						wait: true,
						waitTimeoutS: 300,
						onLine: (line) => {
							recent.push(line);
							if (recent.length > 40) recent.shift();
							log(line);
						},
						signal: ctx.signal,
					});
				} catch (error) {
					// G1-7 I-15: containers `up` recreated from the new model bind into the new checkout (its commit passed the
					// gate); the folder stays with them, and that commit is what a later stop puts back
					if (
						row.source.kind === "git" &&
						(await upMadeContainers(docker, row.name, before))
					) {
						recordRunning(commit ?? null);
						log(
							"up failed after it recreated containers from the new model: the project folder keeps the new commit",
						);
					}
					if (ctx.signal.aborted) throw error;
					await logTails(docker, row.name, log);
					// Compose reports a failure as the first line of its output ("Network ... Creating"); the reason is a later one.
					const reason = whyItFailed(recent);
					throw reason ? new Error(reason) : error;
				}
				// `up` has worked: this model and override are the deployed ones now.
				// G1-8 m-28: the commit goes in with the model; a crash between the renames is settled at the next start.
				if (row.source.kind === "git" && commit)
					writeFileAtomic(layout.runningCommitNext, `${commit}\n`, {
						mode: 0o600,
					});
				// The views go first, the old merged text before anything else: a crash between these renames leaves it
				// absent, never beside the override of another deploy.
				rmSync(layout.deployed, { force: true });
				renameSync(layout.deployedOverrideNext, layout.deployedOverride);
				if (existsSync(layout.deployedNext))
					renameSync(layout.deployedNext, layout.deployed);
				renameSync(layout.frozenEnvNext, layout.frozenEnv);
				renameSync(layout.frozenNext, layout.frozen);
				renameSync(layout.overrideNext, layout.override);
				swapped = true;
				recordRunning(commit ?? null);
				rmSync(layout.runningCommitNext, { force: true });
				project = composeProjectOf(row.name, layout);
				end(START);

				// ---- 7. verify ----
				begin(VERIFY, "Checking the containers");
				const containers = await compose.ps(project);
				for (const [service, def] of Object.entries(model.services)) {
					const profiles = (def as Record<string, unknown>).profiles;
					if (Array.isArray(profiles) && profiles.length > 0) continue;
					const mine = containers.filter((c) => c.service === service);
					if (mine.length === 0) throw new Error(`${service} has no container`);
					for (const c of mine) {
						const fine =
							c.state === "running" ||
							(c.state === "exited" && c.exitCode === 0);
						if (!fine) throw new Error(`${service} is ${c.state}`);
					}
				}
				for (const { service } of published) {
					const expected = proxy.ipFor(row.id, service);
					for (const c of containers.filter((x) => x.service === service)) {
						const got = c.networks.find((n) => n.name === PROXY_NETWORK)?.ip;
						if (got !== expected)
							throw new Error(
								`ip mismatch for ${service}: expected ${expected}, got ${got ?? "none"}`,
							);
					}
				}
				const images = await compose.images(project);
				let note: string | null = null;
				const post = row.hooks.post.trim();
				if (post !== "") {
					log("running the post-deploy hook");
					const hook = await runHook(row.hooks.post, {
						cwd: layout.projectDir,
						stack: row.name,
						revision: p.rev,
						onLine: log,
						signal: ctx.signal,
					});
					if (hook.aborted) throw new Error("cancelled");
					if (hook.code !== 0) {
						note = hook.timedOut
							? "the post-deploy hook timed out"
							: `the post-deploy hook failed (exit ${hook.code})`;
						log(note);
					}
				}
				const durationMs = deps.clock() - started;
				settle({
					result: "succeeded",
					images,
					risks: flags,
					riskKeys,
					overrideText: built.yaml,
					commit,
					durationMs,
					note,
				});
				end(VERIFY);
				return {
					rev: p.rev,
					result: "succeeded",
					images,
					risks: flags,
					riskKeys,
					overrideText: built.yaml,
					durationMs,
					...(note ? { note } : {}),
				};
			} catch (error) {
				ctx.step(step, "failed");
				const notBack = await putBack();
				const message = redactor
					.apply(notBack ? `${messageOf(error)}; ${notBack}` : messageOf(error))
					.slice(0, MAX_NOTE);
				settle({
					result: ctx.signal.aborted ? "cancelled" : "failed",
					note: message,
				});
				throw new Error(message);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		},
	});
}

export const stackDeployJob = createStackDeployJob(() => envJobDeps());

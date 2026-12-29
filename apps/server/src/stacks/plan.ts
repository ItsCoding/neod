import { dirname, join, relative } from "node:path";
import type { ComposeModel, DockerDriver, HelperClient } from "@neo/host";
import {
	type BoxId,
	type ComposeIssue,
	NeoError,
	RISK_TEXT,
	type RiskCode,
	riskValueText,
	type StackApplyInput,
	type StackApplyWire,
	type StackCheck,
	type StackPlanSummary,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import { publicHostname } from "../db/schema.js";
import { Registries, registryLogins } from "../docker/registries.js";
import type { StackDeployParams } from "../jobs/kinds/stack-deploy.js";
import type { ValueRedactor } from "../jobs/redact.js";
import { messageOf } from "../message-of.js";
import { publishedServices } from "../publishing/routes.js";
import {
	frozenModel,
	modelKeys,
	notAllowed,
	revisionModel,
} from "./allowed.js";
import { analyzeCompose, externalInventory } from "./analyze.js";
import { PREPARE, type StepSink, stepper, VALIDATE, WRITE } from "./apply.js";
import {
	assertProjectIsOwn,
	portText,
	publishedPortsOf,
	takenContainerName,
} from "./box-checks.js";
import {
	type BoxRefusal,
	boxRefusalText,
	boxStackRules,
	boxWrittenRules,
} from "./box-rules.js";
import { BOX_TEXT, boxOf, rebasePaths } from "./boxes.js";
import { anchorCaches, pinBuildLinks } from "./build-reads.js";
import {
	sha256Hex,
	writeComposeFile,
	writeFileAtomic,
} from "./compose-file.js";
import { rawRefIssues, variableRefIssues } from "./compose-refs.js";
import { dataSourceOf } from "./data/items.js";
import { placeForDeploy } from "./data/placing.js";
import { StackDataStore } from "./data/store.js";
import type { StackEnv } from "./env.js";
import { protectedForBox, protectedPaths } from "./files-protect.js";
import { bindExclusions, bindSourcesOf } from "./files-set.js";
import type { StackFiles } from "./files-snapshot.js";
import { deployedFootprints } from "./footprint.js";
import { LanSubnets, ProxyIpam } from "./ipam.js";
import type { StackJobDeps } from "./job-deps.js";
import {
	composeProjectOf,
	ownsProjectDir,
	type StackLayout,
} from "./layout.js";
import { modelHashOf } from "./model-hash.js";
import {
	nasMountError,
	panelHomeVerdict,
	panelMountsOf,
	panelSourceProblem,
	readNeoMounts,
} from "./mounts.js";
import { buildOverride } from "./override.js";
import { pinsNamedBy, pinsOf } from "./revisions.js";
import {
	acknowledgeable,
	approvalToken,
	codesOf,
	crossKeys,
	notShown,
	pinProfiles,
	policyFrom,
	riskKey,
	TOP_LEVEL,
	unreviewed,
} from "./risk.js";
import { noteRollback, withNotBack } from "./rollback-files.js";
import { serverSeal } from "./seal.js";
import {
	composeReads,
	MAX_YAML,
	readStackFile,
	stackReader,
} from "./stack-file.js";
import type { RevisionRow, StackRow, StackStore } from "./store.js";

const AUTO_TRIGGERS = ["webhook", "poll", "image-update"];
const MAX_NOTE = 500;

/**
 * What the log says when a deploy stops for the owner: that nothing was started, what the stack asks for (the title of
 * each flag and its service; the codes stay out of the log) and where to allow it.
 */
function approvalLines(added: string[]): string[] {
	const wanted = added.map((key) => {
		const [code, service] = key.split("|");
		const where =
			service && service !== TOP_LEVEL ? service : "the compose file";
		return `  ${where}: ${RISK_TEXT[code as RiskCode].title}`;
	});
	return [
		"neod did not start this stack.",
		"It asks for what you have not allowed yet:",
		...new Set(wanted),
		"Allow it on the stack's page: “Review and deploy”.",
	];
}

/** A stack on another box: what plan looks at there. The model is read here and runs there. */
export interface PlanBox {
	id: BoxId;
	name: string;
	/** What the owner calls this server. */
	thisName: string;
	/** Its LAN address. */
	address: string;
	/** The paths the stack has on that box. */
	layout: StackLayout;
	docker: DockerDriver;
	check(name: string): Promise<StackCheck>;
	/** For the owner file there: a hash of this server's machine id. */
	createdBy: string;
}

/** What plan asks of the git source's guard (the project folder is put back when a deploy stops before its model runs). */
export interface PlanGuard {
	/** The commit the running containers' folder is at; `keep` for the checkout. */
	putBackTo(): string | null;
	putBack(): Promise<string | null>;
}

export interface PlanEnv extends StepSink {
	jobId: string;
	params: StackDeployParams;
	deps: StackJobDeps;
	store: StackStore;
	row: StackRow;
	revision: RevisionRow;
	/** Where the files are read and written; for a stack on another box, a private folder of this job. */
	layout: StackLayout;
	box?: PlanBox;
	docker: DockerDriver;
	/** Makes the folders of the app's data on a data disk. */
	helper: Pick<HelperClient, "call">;
	signal: AbortSignal;
	log(line: string): void;
	redactor: ValueRedactor;
	env: StackEnv;
	files: StackFiles;
	/** A private temporary folder of this job. */
	work: string;
	guard: PlanGuard;
}

export type Planned =
	| {
			kind: "approval";
			note: string;
			risks: RiskCode[];
			riskKeys: string[];
			commit: string | null;
	  }
	| { kind: "ready"; input: StackApplyInput; summary: StackPlanSummary };

/**
 * The part of a deploy that decides: the source, the policy and risk check with the approval gate, the allocations
 * (addresses, subnets), the override, the secrets and registry logins. It may write to the project folder (the compose
 * file of an inline stack, the checkout of a git stack, the files of a rollback), as today; the files of the state
 * folder it writes are the project's `.env` copy and the model that the concurrent-deploy check looks for. Everything apply
 * needs goes into the input it returns.
 *
 * Steps: Prepare source, Validate, and the first part of Write files (apply ends that step).
 */
export async function planDeploy(e: PlanEnv): Promise<Planned> {
	const { params: p, deps, store, row, revision, layout, docker, log, box } = e;
	/** The paths the stack has where it runs. */
	const at = box?.layout ?? layout;
	const compose = docker.compose;
	const steps = stepper(e);

	/** Where a link of the stack's folder may lead too: nowhere else for a git stack. */
	const linkHome =
		row.source.kind === "git" || box ? null : (p.home?.folder ?? null);
	const stackDirs = { root: layout.projectDir, home: linkHome };

	// ---- 1. prepare the source ----
	steps.begin(PREPARE, "Preparing the source");
	if (box) {
		if (row.source.kind !== "inline")
			throw new NeoError("INVALID", BOX_TEXT.source(box.thisName, box.name));
		if (row.hooks.pre.trim() || row.hooks.post.trim())
			throw new NeoError("INVALID", BOX_TEXT.hooks(box.thisName));
		if (row.lanAccess) throw new NeoError("INVALID", BOX_TEXT.lan(box.name));
	}
	let commit = revision.commit;
	// a rollback of a stack on another box: what its unit restores from the copies it has
	let restore: StackApplyWire["restore"] = null;
	if (row.source.kind === "inline") {
		// A rollback puts the files back first: a restore that fails fails the deploy before compose or env are touched.
		if (p.trigger === "rollback" && p.fromRev !== undefined) {
			const target = store.revision(row.id, p.fromRev)?.filesCommit ?? null;
			// I-8: noted before the first change, and put back unless the containers get made (a box does it there)
			const noteFiles = box
				? null
				: await noteRollback({
						layout,
						name: row.name,
						docker,
						rev: p.rev,
						composeText: revision.composeText,
						log,
					});
			if (box) {
				restore = {
					rev: p.fromRev,
					commit: target,
					on: box.name,
					...protectedForBox({ store, row, layout: at, targetRev: p.fromRev }),
				};
			} else if (target === null) {
				log(`Files are left as they are: r${p.fromRev} has no file snapshot`);
			} else {
				try {
					// I-1: what any revision that may be running binds is left alone, snapshot or not
					const live = await protectedPaths({
						files: e.files,
						store,
						db: deps.db,
						row,
						layout,
						targetRev: p.fromRev,
					});
					const done = await e.files.restore(
						{
							id: row.id,
							dir: layout.projectDir,
							rev: p.fromRev,
							targetCommit: target,
							currentExclude: live,
						},
						(before) => noteFiles?.({ before, after: target }),
					);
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
		const text = readStackFile(layout.composeFile, stackDirs, MAX_YAML);
		if (text === null)
			throw new Error(`${layout.composeFile} does not exist any more`);
		if (sha256Hex(text) !== revision.composeSha256)
			store.updateRevision(row.id, p.rev, {
				composeText: text,
				composeSha256: sha256Hex(text),
			});
	} else {
		if (!deps.git) throw new Error("this host cannot fetch git stacks yet");
		commit = (
			await deps.git(
				row,
				{ log, signal: e.signal },
				{ commit: revision.commit, keep: e.guard.putBackTo() },
			)
		).commit;
		const text = readStackFile(layout.composeFile, stackDirs, MAX_YAML);
		if (text === null)
			throw new Error("the compose file is not in the checkout");
		store.updateRevision(row.id, p.rev, {
			commit,
			composeText: text,
			composeSha256: sha256Hex(text),
		});
	}
	steps.end(PREPARE);

	// ---- 2. validate: policy, risk, approval ----
	steps.begin(VALIDATE, "Checking the compose file");
	const probe = e.env.materialise(row, {
		dir: e.work,
		plain: revision.envPlain,
	});
	e.redactor.learn(probe.secretValues);
	// What keys are made with here: this server's key, also for a stack on another box (this server decides).
	const seal = serverSeal(deps.secrets, probe.secretValues);
	// The project's `.env` is read once, into the state folder; the check and the start both use that copy
	// (a container with a writable project folder cannot change it in between).
	const frozenEnv = readStackFile(layout.dotEnv, stackDirs) ?? "";
	writeFileAtomic(layout.frozenEnvNext, frozenEnv, { mode: 0o600 });
	/** A stack on another box: the first of the refusals ends the deploy. */
	const refuseForBox = ([refusal]: BoxRefusal[]): void => {
		if (box && refusal)
			throw new NeoError(
				"INVALID",
				boxRefusalText(refusal, { box: box.name, thisName: box.thisName }),
			);
	};
	if (box) refuseForBox(boxWrittenRules(at.projectDir, revision.composeText));
	// before Compose: what it cannot read it quotes, and a pipe it waits for
	const reads = {
		composeFile: layout.composeFile,
		composeDir: layout.composeDir,
		projectDir: layout.projectDir,
		home: linkHome,
	};
	const refuseUnread = ([first]: ComposeIssue[]): void => {
		if (first) throw new NeoError("INVALID", first.message);
	};
	const refs = composeReads(reads);
	refuseUnread(refs.issues);
	const checkProject = {
		name: row.name,
		directory: layout.composeDir,
		root: layout.projectDir,
		// the job's private folder holds the env files of this check: each is named, and so given. The files of a stack
		// on another box are read in such a folder of neod's own
		reads: box ? [layout.neoDir, layout.projectDir] : [layout.neoDir],
		files: [layout.composeFile],
		envFiles: [layout.frozenEnvNext, probe.stackEnv, probe.secretsEnv],
	};
	const asWritten = (await compose.config(checkProject, { interpolate: false }))
		.model;
	// the paths with a variable, and what Compose itself lists, before it opens one of them
	const judged = {
		base: layout.composeDir,
		projectDir: layout.projectDir,
		...stackReader(reads),
	};
	refuseUnread(rawRefIssues(asWritten, refs.variables, judged));
	refuseUnread(
		await variableRefIssues({
			...judged,
			variables: refs.variables,
			compose,
			project: checkProject,
			work: e.work,
		}),
	);
	const resolved = await compose.config(checkProject, { interpolate: true });
	// for another box: the paths Compose resolved in the folder here are the ones below the stack's folder there
	const raw = box
		? rebasePaths(asWritten, layout.projectDir, at.projectDir)
		: asWritten;
	const model: ComposeModel = box
		? rebasePaths(resolved.model, layout.projectDir, at.projectDir)
		: resolved.model;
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
	// a stack on another box shares no path, volume or network with the stacks of this server
	// not `async`: a stack of this server takes the very same steps as before there were boxes
	const footprints = (skipOwnNext: boolean) =>
		box
			? Promise.resolve([])
			: deployedFootprints(store, deps.roots, row, {
					panelOf,
					volumes: () => docker.volumes(),
					skipOwnNext,
				});
	if (box) {
		if (mine.length > 0 || neoMounts.length > 0)
			throw new NeoError(
				"INVALID",
				boxRefusalText(
					{ code: "outside", service: null },
					{ box: box.name, thisName: box.thisName },
				),
			);
		refuseForBox(
			boxStackRules(model, at.projectDir, {
				composeText: revision.composeText,
				rawModel: raw,
			}),
		);
	}
	// fail closed: an external network or volume that cannot be looked at is not joined
	const existing = await externalInventory(model, box?.docker ?? docker);
	const policy = policyFrom({
		projects: deps.roots.projects,
		proxySubnet: deps.proxySubnet,
		lanSubnet: deps.lanSubnet,
		dockerPool: deps.dockerPool,
	});
	const others = await footprints(false);
	const profiles = new Map<string, Buffer | null>();
	const analysis = analyzeCompose(model, {
		linkHome,
		profiles,
		projectDir: at.projectDir,
		baseDir: at.composeDir,
		nasMounts: p.nasMounts,
		warnings: resolved.warnings,
		rawModel: raw,
		composeFile: {
			path: at.composeFile,
			base: dirname(at.composeFile),
		},
		existing,
		strictExternal: true,
		others,
		panel: mine,
		home: p.home ?? null,
		homeDown: p.homeDown === true,
		strictHome: true,
		policy,
		seal,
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
	const riskKeys = analysis.flags
		.filter((f) => f.code !== "published_ports")
		.map(riskKey);
	const token = approvalToken(
		commit ?? null,
		store.revision(row.id, p.rev)?.composeSha256 ?? revision.composeSha256,
		riskKeys,
	);
	// A create from the wizard's Review step: the variables are filled in here for the first time (and this server's other
	// stacks looked at), so the file can ask for more than was shown and ticked there. Then it waits like any other.
	const beyondReview = p.reviewed
		? unreviewed(riskKeys, p.reviewed, p.acknowledge, at.projectDir)
		: [];
	// What the owner allowed this stack before and is unchanged stays allowed; `added` is what is asked for.
	const deployed =
		row.deployedRev === null ? null : store.revision(row.id, row.deployedRev);
	let added = riskKeys;
	// A rollback may also do what the revision it goes back to was allowed; the files are that revision's.
	const target =
		p.trigger === "rollback" && p.fromRev !== undefined
			? store.revision(row.id, p.fromRev)
			: null;
	const dirs = {
		root: at.projectDir,
		base: at.composeDir,
		linkHome,
		profiles,
	};
	// a build input that goes through a link of the folder, followed now, while what it leads to is what was just judged
	// (a box builds nothing)
	const links = box
		? { model, pinned: [] }
		: pinBuildLinks(model, dirs, { stacksRoot: policy.projectsRoot });
	/** What the model of a revision asks for, judged as the new file is. */
	const asksFor = async (model: ComposeModel | null) =>
		modelKeys(model, {
			docker: box?.docker ?? docker,
			dirs,
			policy: { ...policy, ...(p.home ? { home: p.home.folder } : {}) },
			others,
			panel: mine,
			seal,
		});
	const remade = (of: RevisionRow) =>
		revisionModel({
			row,
			revision: of,
			compose,
			env: e.env,
			work: join(e.work, `r${of.rev}`),
			folder: box ? at.projectDir : at.composeDir,
		});
	if (deployed && added.length > 0)
		added = await notAllowed(analysis.flags, deployed.riskKeys, async () =>
			asksFor(box ? await remade(deployed) : frozenModel(layout)),
		);
	if (target && added.length > 0) {
		const beyond = await notAllowed(analysis.flags, target.riskKeys, async () =>
			asksFor(await remade(target)),
		);
		added = added.filter((key) => beyond.includes(key));
	}
	// A deploy by hand: a tick counts for what the dialog showed with it, and for nothing that turned up since (the
	// draft, a variable or the folder's files changed in between).
	const unseen =
		p.trigger === "manual" ? notShown(added, p.shown ?? [], at.projectDir) : [];
	/** What waits for the owner: the new settings to tick, and the ones that are allowed already. */
	const waiting = (): NonNullable<StackRow["approval"]> => ({
		commit: commit ?? null,
		risks: codesOf(added),
		details: added,
		allowed: riskKeys.filter((key) => !added.includes(key)),
		token,
		at: deps.clock(),
		...(p.fromRev === undefined
			? {}
			: {
					again: { fromRev: p.fromRev, rollback: p.trigger === "rollback" },
				}),
	});
	const approving = p.trigger === "approval" || p.approvalToken !== undefined;
	if (
		!approving &&
		(AUTO_TRIGGERS.includes(p.trigger) ||
			p.trigger === "rollback" ||
			p.gateDetails ||
			beyondReview.length > 0 ||
			unseen.length > 0)
	) {
		if (added.length > 0) {
			const asks = `needs approval: ${codesOf(added).join(", ")}`;
			// the log says what the ticks did not cover; the approval below asks for all of it, nothing being allowed yet
			const asked = beyondReview.length > 0 ? beyondReview : added;
			for (const line of approvalLines(asked)) log(line);
			const failed = await e.guard.putBack();
			const notBack = failed && e.redactor.apply(failed).slice(0, MAX_NOTE);
			store.update(
				row.id,
				{ approval: { ...waiting(), ...(notBack ? { note: notBack } : {}) } },
				deps.clock(),
			);
			return {
				kind: "approval",
				note: withNotBack(asks, notBack, MAX_NOTE),
				risks: flags,
				riskKeys,
				commit,
			};
		}
	} else {
		// The owner approved one revision (commit, compose text and flags) and the ticks shown with it; anything else is
		// a new look, at what is there now.
		if (
			approving &&
			(p.approvalToken !== token ||
				added.some((key) => !row.approval?.details.includes(key)))
		) {
			store.update(
				row.id,
				{ approval: added.length > 0 ? waiting() : null },
				deps.clock(),
			);
			const next = p.trigger === "rollback" ? "roll back again" : "deploy it";
			throw new NeoError(
				"INVALID",
				added.length > 0
					? "the revision changed since you looked at it; review it again"
					: `nothing in this revision needs your approval any more; ${next}`,
			);
		}
		const missing = codesOf(added).filter((f) => !p.acknowledge.includes(f));
		if (missing.length > 0)
			throw new NeoError(
				"INVALID",
				`acknowledge ${missing.join(", ")}${box ? ` (on ${box.name})` : ""}`,
			);
	}
	steps.end(VALIDATE);

	// ---- 3. write files (the first part: what the files will hold) ----
	steps.begin(WRITE, "Writing the files");
	// The model goes to the state folder first (under its temporary name): apply writes it again, but this one is what the
	// check of the stacks in flight below reads.
	await deps.afterCheck?.(row.name);
	// a seccomp profile is read by Compose at every `up`: it gets neod's copy of what was just judged and approved
	const frozen = box
		? model
		: pinProfiles(
				anchorCaches(links.model, dirs),
				dirs,
				join(layout.neoDir, "profiles"),
			);
	writeFileAtomic(layout.frozenNext, JSON.stringify(frozen), { mode: 0o600 });
	// G1-4 I-11: stacks are queued one by one, not across each other, and this check was made minutes ago. Written
	// first, read now: of two deploys in flight at least one sees the other's model here. Anything that was not in
	// the set judged at Validate stops the deploy; the next one compares with the model written above.
	const fresh = crossKeys(
		model,
		{ root: at.projectDir, base: at.composeDir },
		await footprints(true),
		mine,
		existing,
		seal,
	).filter((key) => !riskKeys.includes(key));
	if (fresh.length > 0)
		throw new NeoError(
			"CONFLICT",
			`another stack changed while this one was being checked (${fresh.map(riskValueText).join("; ")}); deploy again`,
		);
	// The first line of the log is the exact command, so the owner can run it by hand.
	if (box) log(`On ${box.name}:`);
	log(
		compose.commandLine(
			{
				...composeProjectOf(row.name, at, () => false),
				files: [at.frozenNext, at.overrideNext],
				envFiles: [at.frozenEnvNext, at.stackEnv, at.secretsEnv],
			},
			"up",
		),
	);
	for (const link of links.pinned)
		log(
			e.redactor.apply(
				`The build follows a link: ${relative(at.projectDir, link.written)} leads to ${link.target}, which this deploy builds from by that name.`,
			),
		);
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
	if (box && (internalServices.length > 0 || publicServices.length > 0))
		throw new NeoError(
			"INVALID",
			BOX_TEXT.web(box.name, box.address, row.direct?.hostPort ?? null),
		);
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
	let pins = p.trigger === "rollback" ? pinsOf(revision.images) : {};
	if (box) {
		// the image names of that revision are what the box said it ran
		const named = pinsNamedBy(pins, model.services);
		for (const service of Object.keys(pins))
			if (!(service in named))
				log(`The image of ${service} is not held at the version it had then`);
		pins = named;
	}
	// where the app's data lies: what neod has placed stays there, new data goes to the app's place
	const data = box
		? []
		: await placeForDeploy(
				{ store: new StackDataStore(deps.db), docker, helper: e.helper },
				{
					stack: row,
					model,
					source: dataSourceOf(
						row,
						at,
						ownsProjectDir(row, deps.roots.projects),
						neoMounts,
						new StackDataStore(deps.db).placedItems(row.id),
					),
					now: deps.clock(),
					log,
				},
			);
	const built = buildOverride({
		model,
		data,
		stackId: row.id,
		stackName: row.name,
		published,
		direct: row.direct,
		otherDirectPorts: store
			.list()
			.filter((s) => s.id !== row.id && s.direct && boxOf(s) === boxOf(row))
			.map((s) => s.direct?.hostPort ?? 0),
		lanIp: box?.address ?? deps.lanIp,
		lanAccess: row.lanAccess,
		ipFor: (service) => proxy.ipFor(row.id, service),
		subnetFor: (network) => lan.subnetFor(row.id, network),
		restartPolicy: row.restartPolicy,
		limits: row.limits,
		mounts: neoMounts,
		home: p.home?.folder ?? null,
		pins,
	});
	const bad = built.issues.find((i) => i.severity === "error");
	if (bad) throw new NeoError("INVALID", bad.message);
	if (box) await lookAtBox(box, row, model);
	// Addresses and subnets the stack no longer needs go back to the pool.
	const keep = new Set([...published.map((s) => s.service), ...ownNetwork]);
	// An address on a network of its own (the dev server of an app) is not given back here, also when its name is switched
	// off: it would come back on neo-proxy at the next publish. It goes when the stack is deleted.
	for (const held of proxy.forStack(row.id))
		if (!keep.has(held.service) && !proxy.isExternal(row.id, held.service))
			proxy.release(row.id, held.service);
	if (!row.lanAccess) lan.release(row.id);
	// The variables apply writes; the values are learned by the redactor before anything more is logged.
	const values = e.env.values(row, { plain: revision.envPlain });
	e.redactor.learn(Object.values(values.secret).filter((v) => v !== ""));
	// Stored registry logins for the images of this stack: handed to the pull as a one-call config folder (never argv,
	// never the job's log), and learned by the redactor.
	const logins = registryLogins(
		new Registries(deps.db, deps.secrets, deps.clock),
		Object.values(model.services).map((s) =>
			typeof (s as Record<string, unknown>).image === "string"
				? ((s as Record<string, unknown>).image as string)
				: "",
		),
	);
	e.redactor.learn(logins.map((l) => l.password));
	// What the snapshot of an inline stack's folder needs from the database.
	const kept = store.revisions(row.id, 1000);
	const snapshot =
		row.source.kind !== "inline"
			? null
			: {
					keepRevs: kept.map((r) => r.rev),
					previousCommit:
						kept.find((r) => r.rev < p.rev && r.filesCommit !== null)
							?.filesCommit ?? null,
					exclude: bindExclusions(at.projectDir, [
						...bindSourcesOf(model),
						...mine.map((m) => m.source),
					]),
				};
	return {
		kind: "ready",
		summary: {
			risks: flags,
			riskKeys,
			overrideText: box ? e.redactor.apply(built.yaml) : built.yaml,
			commit,
		},
		input: {
			v: 1,
			jobId: e.jobId,
			stackId: row.id,
			name: row.name,
			action: "deploy",
			revision: p.rev,
			sourceKind: row.source.kind,
			commit,
			env: values,
			frozen: frozen as unknown as StackApplyInput["frozen"],
			frozenEnv,
			override: built.yaml,
			hooks: { pre: row.hooks.pre, post: row.hooks.post },
			recreateNetworks: p.recreateNetworks,
			registryAuth: logins,
			snapshot,
			proxyIps: Object.fromEntries(
				published.map((s) => [s.service, proxy.ipFor(row.id, s.service)]),
			),
			remove: null,
			service: null,
			...(box
				? {
						files: [
							{ path: "compose.yaml" as const, text: revision.composeText },
						],
						modelHash: modelHashOf(model, built.yaml, frozenEnv),
						directPort: row.direct?.hostPort ?? null,
						box: box.id,
						createdBy: box.createdBy,
						restore,
					}
				: {}),
		},
	};
}

/**
 * What only the box itself knows, asked before anything is sent to it: Docker and the processor there, that the project of
 * the stack's name is the stack's own, its container names and published ports. The apply there looks again, and at what
 * listens besides Docker.
 */
async function lookAtBox(
	box: PlanBox,
	row: StackRow,
	model: ComposeModel,
): Promise<void> {
	const found = await box.check(row.name);
	if (!found.docker)
		throw new NeoError("CONFLICT", `Docker does not answer on ${box.name}`);
	if (found.arch !== process.arch)
		throw new NeoError(
			"INVALID",
			`${box.name} has another kind of processor; apps cannot run there.`,
		);
	if (found.owner !== null && found.owner !== row.id)
		throw new NeoError(
			"CONFLICT",
			`The files of an app named ${row.name} on ${box.name} belong to another app`,
		);
	const containers = await box.docker.containers({ all: true });
	assertProjectIsOwn(containers, row, box.name);
	const taken = takenContainerName(model, containers, row.id);
	if (taken)
		throw new NeoError(
			"CONFLICT",
			`The container name ${taken} is already used on ${box.name}`,
		);
	const port = row.direct?.hostPort;
	const others = containers.filter((c) => c.labels["dev.neo.stack"] !== row.id);
	if (port !== undefined && publishedPortsOf(others).has(port))
		throw new NeoError("CONFLICT", portText(port, box.name));
}

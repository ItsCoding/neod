import {
	AddMountInput,
	ApprovalInput,
	ComposeCheck,
	ComposeGetResult,
	ComposeSaveInput,
	ComposeValidateInput,
	CreateStackInput,
	CreateStackResult,
	DeleteStackInput,
	DeployedView,
	DeployInput,
	Deployment,
	DeploymentsInput,
	DeployResultView,
	DetachGitInput,
	DetachGitResult,
	EnvDeleteInput,
	EnvExportInput,
	EnvImportInput,
	EnvImportResult,
	EnvRevealInput,
	EnvSetInput,
	EnvSummary,
	Exposure,
	FilesDiff,
	FilesDiffInput,
	FilesRestorePlan,
	FilesRestorePlanInput,
	FilesStatus,
	FilesStatusInput,
	GitAccessInput,
	GitAccessResult,
	GitDeployKeyInput,
	GitDeployKeyResult,
	GitDropDraftKeyInput,
	HostnameAddInput,
	HostnameRemoveInput,
	HostnameTestInput,
	HostnameTestResult,
	HostnameUpdateInput,
	InternalAddInput,
	InternalRemoveInput,
	InternalUpdateInput,
	JobId,
	MoveStackDataInput,
	NeoError,
	PathBrowseInput,
	PathEntry,
	PullNowResult,
	RemoveMountInput,
	Revision,
	RevisionComposeInput,
	RevisionsInput,
	RollbackInput,
	SetDirectInput,
	SetLanAccessInput,
	SleepSettings,
	Stack,
	StackActionInput,
	StackDataCopyInput,
	StackDataView,
	StackDetail,
	StackIconAddressInput,
	StackIconUploadInput,
	StackOldData,
	StackRefInput,
	StackSettingsInput,
	StackStorage,
	type StacksEvent,
	UpdateMountInput,
	WebhookSecretResult,
	WITHHELD,
} from "@neo/shared";
import { z } from "zod";
import { mayReadSecrets } from "../access/enforce.js";
import { refuseWithheld } from "../access/withheld.js";
import { auditActor, writeAudit } from "../auth/audit.js";
import type { Context } from "../context.js";
import { onNotLive } from "../gateway/service.js";
import type { GitStacks } from "../git/service.js";
import type { Publishing } from "../publishing/service.js";
import { BOX_TEXT } from "../stacks/boxes.js";
import { pieceName } from "../stacks/data/items.js";
import type { StackData } from "../stacks/data/service.js";
import type { StackMounts } from "../stacks/mounts.js";
import type { StackService } from "../stacks/service.js";
import {
	allowOpening,
	authedProcedure,
	requirePanelSession,
	router,
	sessionActive,
	terminalShellProcedure,
} from "../trpc.js";
import { cloudflareOf } from "./cloudflare.js";
import { publicNameSteps } from "./public-tell.js";
import { Ok } from "./stub.js";

// Inside a session nothing asks for the password again (the sign-in carries the security, per network); the network access policy
// still decides what this network may do. The calls that grant or exercise root-equivalent power (approving risks, a deploy that
// acknowledges them, a mount outside the stack folder or on the NAS, a hook or LAN access in the settings, an exposure turned on,
// revealing a secret) are audited like the rest.

const JobResult = z.object({ jobId: JobId });

export function stacksOf(ctx: Context): StackService {
	const stacks = ctx.services.stacks;
	if (!stacks) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return stacks;
}

export function gitOf(ctx: Context): GitStacks {
	const git = ctx.services.git;
	if (!git) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return git;
}

export function mountsOf(ctx: Context): StackMounts {
	const mounts = ctx.services.stackMounts;
	if (!mounts) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return mounts;
}

/** Where the apps' data lies. */
export function dataOfApps(ctx: Context): StackData {
	const data = ctx.services.stackData;
	if (!data) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return data;
}

/** The icons and the stack a call is about. */
function iconTarget(ctx: Context, name: string) {
	const icons = ctx.services.stackIcons;
	if (!icons) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	const row = stacksOf(ctx).store.byName(name);
	if (!row) throw new NeoError("NOT_FOUND", `The stack ${name} does not exist`);
	return { icons, stackId: row.id };
}

export function publishingOf(ctx: Context): Publishing {
	const publishing = ctx.services.publishing;
	if (!publishing) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	return publishing;
}

export const auditStack = (
	ctx: Context,
	action: string,
	target: string,
	detail?: Record<string, unknown>,
) => {
	// the target of a stack action starts with the stack's name; one on another box is recorded with its box
	const box = ctx.services.stacks?.store.byName(
		target.split(" ")[0] ?? "",
	)?.box;
	writeAudit(ctx.deps.db, ctx.deps.clock(), {
		...auditActor(ctx),
		action,
		target,
		ip: ctx.ip,
		...(box ? { box } : {}),
		...(detail ? { detail } : {}),
	});
};

const MAX_BACKLOG = 200;

/** A stack without the texts that can hold a password: its hooks, and what an approval quotes from the compose file. */
function withoutTexts(detail: StackDetail): StackDetail {
	const { approval } = detail;
	return {
		...detail,
		withheld: true,
		// that there is a hook is said, not what it runs
		hooks: {
			pre: detail.hooks.pre.trim() ? WITHHELD : "",
			post: detail.hooks.post.trim() ? WITHHELD : "",
		},
		approval: approval && {
			...approval,
			details: [],
			allowed: undefined,
			token: "",
		},
	};
}

/** The variables by name: every value is left out, whatever the name says about it. */
function withoutValues(summary: EnvSummary): EnvSummary {
	return {
		...summary,
		vars: summary.vars.map((v) =>
			v.value === null ? v : { ...v, value: WITHHELD, withheld: true },
		),
	};
}

export const stacksRouter = router({
	sleep: router({
		get: authedProcedure
			.input(StackRefInput)
			.query(
				({ ctx, input }) => ctx.services.stackSleep?.view(input.name) ?? null,
			),
		save: authedProcedure
			.input(StackRefInput.extend({ settings: SleepSettings.nullable() }))
			.mutation(async ({ ctx, input }) => {
				requirePanelSession(ctx);
				const service = ctx.services.stackSleep;
				if (!service)
					throw new NeoError(
						"UNAVAILABLE",
						"Stack sleep needs the neod gateway.",
					);
				await service.save(input.name, input.settings);
				auditStack(
					ctx,
					input.settings ? "stack.sleep.configure" : "stack.sleep.disable",
					input.name,
				);
			}),
		command: authedProcedure
			.input(
				StackRefInput.extend({ command: z.enum(["wake", "sleep", "keep"]) }),
			)
			.mutation(async ({ ctx, input }) => {
				requirePanelSession(ctx);
				const service = ctx.services.stackSleep;
				if (!service)
					throw new NeoError(
						"UNAVAILABLE",
						"Stack sleep needs the neod gateway.",
					);
				await service.command(input.name, input.command);
				auditStack(ctx, `stack.sleep.${input.command}`, input.name);
			}),
	}),
	list: authedProcedure
		.output(z.array(Stack))
		.query(({ ctx }) => stacksOf(ctx).list()),

	/**
	 * Starts with a full snapshot (also after a reconnect), then upserts and removals. The session is re-checked before
	 * each yield, so a revoked or expired one ends the stream.
	 */
	watch: authedProcedure.subscription(async function* ({ ctx, signal }) {
		const stacks = stacksOf(ctx);
		let backlog: StacksEvent[] = [];
		let wake = () => {};
		let overflow = false;
		// Listening starts before the snapshot is read, so nothing between the two is lost (a repeat is harmless).
		const onChange = (event: StacksEvent) => {
			backlog.push(event);
			if (backlog.length > MAX_BACKLOG) {
				backlog = [];
				overflow = true;
			}
			wake();
		};
		stacks.events.on("change", onChange);
		signal?.addEventListener("abort", () => wake());
		const active = () => {
			if (!ctx.session || !sessionActive(ctx, ctx.session)) {
				throw new NeoError("UNAUTHENTICATED", "Sign in first");
			}
		};
		try {
			active();
			yield { kind: "snapshot", stacks: await stacks.list() } as const;
			while (!signal?.aborted) {
				if (overflow) {
					overflow = false;
					active();
					yield { kind: "snapshot", stacks: await stacks.list() } as const;
					continue;
				}
				const next = backlog.shift();
				if (!next) {
					await new Promise<void>((resolve) => {
						wake = resolve;
						if (backlog.length > 0 || overflow || signal?.aborted) resolve();
					});
					continue;
				}
				active();
				yield next;
			}
		} finally {
			stacks.events.off("change", onChange);
		}
	}),

	get: authedProcedure
		.input(StackRefInput)
		.output(StackDetail)
		.query(async ({ ctx, input }) => {
			const detail = await stacksOf(ctx).get(input.name);
			if (!detail)
				throw new NeoError(
					"NOT_FOUND",
					`The stack ${input.name} does not exist`,
				);
			return mayReadSecrets(ctx, "docker") ? detail : withoutTexts(detail);
		}),

	create: authedProcedure
		.input(CreateStackInput)
		.output(CreateStackResult)
		.mutation(async ({ ctx, input }) => {
			refuseWithheld(input.env.map((v) => [v.key, v.value]));
			const result = await stacksOf(ctx).create(input);
			// the ticks of the wizard's Review step let the first deploy of a pasted file run with root-equivalent power
			const ticked =
				input.deploy && input.source.kind === "inline"
					? (input.review?.acknowledge ?? [])
					: [];
			auditStack(
				ctx,
				"stack.create",
				`${input.name}${ticked.length > 0 ? ` acknowledged ${ticked.join(",")}` : ""}${
					input.direct ? ` direct port ${input.direct.hostPort}` : ""
				}`,
			);
			return result;
		}),

	delete: authedProcedure
		.input(DeleteStackInput)
		.output(JobResult)
		.mutation(async ({ ctx, input }) => {
			const result = await stacksOf(ctx).delete(input);
			auditStack(ctx, "stack.delete", input.name);
			return result;
		}),

	action: authedProcedure
		.input(StackActionInput)
		.output(JobResult)
		.mutation(async ({ ctx, input }) => {
			const result = await stacksOf(ctx).action(input);
			auditStack(ctx, `stack.${input.action}`, input.name);
			return result;
		}),

	deploy: authedProcedure
		.input(DeployInput)
		.output(DeployResultView)
		.mutation(async ({ ctx, input }) => {
			// Acknowledging risk codes is what lets a revision run with root-equivalent power.
			const result = await stacksOf(ctx).deploy(input);
			auditStack(
				ctx,
				"stack.deploy",
				`${input.name} r${result.rev}${input.acknowledge.length > 0 ? ` acknowledged ${input.acknowledge.join(",")}` : ""}`,
			);
			return result;
		}),

	rollback: authedProcedure
		.input(RollbackInput)
		.output(DeployResultView)
		.mutation(async ({ ctx, input }) => {
			const stacks = stacksOf(ctx);
			// The dry run before the job: how many files this rollback will touch (a failed plan counts as none; the job decides).
			const filesRestored = await stacks
				.filesRestorePlan({ name: input.name, rev: input.rev })
				.then((plan) => plan.total)
				.catch(() => 0);
			const result = await stacks.rollback(input);
			auditStack(ctx, "stack.rollback", `${input.name} to r${input.rev}`, {
				filesRestored,
			});
			return result;
		}),

	/** The folder against the deployed revision's snapshot (the Files tab banner). */
	filesStatus: authedProcedure
		.input(FilesStatusInput)
		.output(FilesStatus)
		.query(({ ctx, input }) => stacksOf(ctx).filesStatus(input.name)),

	/**
	 * One changed file of a revision as text (or a note when it is binary, too large or not versioned). It returns file content
	 * (the files of a stack, `config/*.env` in subfolders included), which the Files app gives only through its gate, so this
	 * takes the same one: a signed-in session and the transport rule. A deviation from the spec, which says `authedProcedure`
	 * for the reads (docs/stack-files.md).
	 */
	filesDiff: terminalShellProcedure
		.input(FilesDiffInput)
		.output(FilesDiff)
		.query(({ ctx, input }) => stacksOf(ctx).filesDiff(input)),

	/**
	 * The real path of a directory stack's folder, checked again against the rule of its creation: the folder the Assistant's
	 * file tools are confined to (final review I-1). INVALID when it was moved or replaced by a link that leads elsewhere.
	 */
	directoryFolder: authedProcedure
		.input(StackRefInput)
		.output(z.object({ path: z.string() }))
		.query(async ({ ctx, input }) => ({
			path: await stacksOf(ctx).directoryFolder(input.name),
		})),

	/** The owner's own picture of a stack. The bytes and the address are judged in `docker/stack-icons.ts`. */
	icon: router({
		upload: authedProcedure
			.input(StackIconUploadInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				const { icons, stackId } = iconTarget(ctx, input.name);
				icons.setUpload(stackId, Buffer.from(input.png, "base64"));
				auditStack(ctx, "stack.icon.set", `${input.name} upload`);
				stacksOf(ctx).touch(input.name);
				return { ok: true as const };
			}),
		fromAddress: authedProcedure
			.input(StackIconAddressInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				const { icons, stackId } = iconTarget(ctx, input.name);
				await icons.setFromAddress(stackId, input.url);
				// the host only: an address may carry a key in its path or query
				auditStack(
					ctx,
					"stack.icon.set",
					`${input.name} address ${new URL(input.url).host}`,
				);
				stacksOf(ctx).touch(input.name);
				return { ok: true as const };
			}),
		remove: authedProcedure
			.input(StackRefInput)
			.output(Ok)
			.mutation(({ ctx, input }) => {
				const { icons, stackId } = iconTarget(ctx, input.name);
				icons.remove(stackId);
				auditStack(ctx, "stack.icon.remove", input.name);
				stacksOf(ctx).touch(input.name);
				return { ok: true as const };
			}),
	}),

	/** "What gets deployed": reads two files of the state folder, runs nothing. */
	deployedView: authedProcedure
		.input(StackRefInput)
		.output(DeployedView)
		.query(({ ctx, input }) => stacksOf(ctx).deployedView(input.name)),

	/** What a rollback to a revision would do to the files. */
	filesRestorePlan: authedProcedure
		.input(FilesRestorePlanInput)
		.output(FilesRestorePlan)
		.query(({ ctx, input }) => stacksOf(ctx).filesRestorePlan(input)),

	approve: authedProcedure
		.input(ApprovalInput)
		.output(DeployResultView)
		.mutation(async ({ ctx, input }) => {
			const result = await stacksOf(ctx).approve(input);
			auditStack(
				ctx,
				"stack.approve",
				`${input.name} acknowledged ${input.acknowledge.join(",")}`,
			);
			return result;
		}),

	revisions: authedProcedure
		.input(RevisionsInput)
		.output(z.array(Revision))
		.query(async ({ ctx, input }) => {
			const revisions = await stacksOf(ctx).revisions(input.name, input.limit);
			// a digest of the compose text would let what stands in it be guessed
			return mayReadSecrets(ctx, "docker")
				? revisions
				: revisions.map((r) => ({ ...r, composeSha256: "" }));
		}),

	/** The deploy history of a stack, newest first; the log of an entry is `jobs.logTail` of its `jobId`. */
	deployments: router({
		list: authedProcedure
			.input(DeploymentsInput)
			.output(z.array(Deployment))
			.query(({ ctx, input }) =>
				stacksOf(ctx).deployments(input.name, input.limit),
			),
	}),

	revisionCompose: authedProcedure
		.input(RevisionComposeInput)
		.output(z.object({ text: z.string() }))
		.query(({ ctx, input }) =>
			stacksOf(ctx).revisionCompose(input.name, input.rev),
		),

	compose: router({
		get: authedProcedure
			.input(StackRefInput)
			.output(ComposeGetResult)
			.query(({ ctx, input }) => stacksOf(ctx).composeGet(input.name)),
		save: authedProcedure
			.input(ComposeSaveInput)
			.output(z.object({ sha256: z.string() }))
			.mutation(async ({ ctx, input }) => {
				stacksOf(ctx).assertShown(input.name, input.id);
				const result = await stacksOf(ctx).composeSave(input);
				auditStack(ctx, "stack.compose.save", input.name);
				return result;
			}),
		validate: authedProcedure
			.input(ComposeValidateInput)
			.output(ComposeCheck)
			.mutation(({ ctx, input }) => stacksOf(ctx).validate(input)),
	}),

	settings: router({
		// The audit row names the settings that changed, never their content (a hook is a script).
		update: authedProcedure
			.input(StackSettingsInput)
			.output(StackDetail)
			.mutation(async ({ ctx, input }) => {
				refuseWithheld([
					["the pre-deploy hook", input.patch.hooks?.pre],
					["the post-deploy hook", input.patch.hooks?.post],
				]);
				const detail = await stacksOf(ctx).updateSettings(input);
				auditStack(
					ctx,
					"stack.settings",
					`${input.name} ${Object.keys(input.patch).sort().join(",")}`,
				);
				return detail;
			}),
	}),

	env: router({
		list: authedProcedure
			.input(StackRefInput)
			.output(EnvSummary)
			.query(async ({ ctx, input }) => {
				const summary = await stacksOf(ctx).env.list(input.name);
				return mayReadSecrets(ctx, "docker") ? summary : withoutValues(summary);
			}),
		// The audit rows name the stack and the key, never a value.
		set: authedProcedure
			.input(EnvSetInput)
			.output(EnvSummary)
			.mutation(async ({ ctx, input }) => {
				const stacks = stacksOf(ctx);
				stacks.assertShown(input.name, input.id);
				refuseWithheld([[input.key, input.value]]);
				stacks.env.set(input.name, input.key, input.kind, input.value);
				auditStack(ctx, "stack.env.set", `${input.name} ${input.key}`);
				return stacks.env.list(input.name);
			}),
		delete: authedProcedure
			.input(EnvDeleteInput)
			.output(EnvSummary)
			.mutation(async ({ ctx, input }) => {
				const stacks = stacksOf(ctx);
				stacks.assertShown(input.name, input.id);
				stacks.env.delete(input.name, input.key);
				auditStack(ctx, "stack.env.delete", `${input.name} ${input.key}`);
				return stacks.env.list(input.name);
			}),
		import: authedProcedure
			.input(EnvImportInput)
			.output(EnvImportResult)
			.mutation(({ ctx, input }) => {
				const stacks = stacksOf(ctx);
				stacks.assertShown(input.name, input.id);
				refuseWithheld([["the imported text", input.text]]);
				const result = stacks.env.import(
					input.name,
					input.text,
					input.secretsByName,
				);
				auditStack(ctx, "stack.env.import", input.name);
				return result;
			}),
		// Secrets leave the server only here and in `reveal`; both are audited.
		export: authedProcedure
			.input(EnvExportInput)
			.output(z.object({ text: z.string() }))
			.mutation(({ ctx, input }) => {
				const text = stacksOf(ctx).env.export(input.name, input.includeSecrets);
				if (input.includeSecrets)
					auditStack(ctx, "stack.secret.export", input.name);
				return { text };
			}),
		reveal: authedProcedure
			.input(EnvRevealInput)
			.output(z.object({ value: z.string() }))
			.mutation(({ ctx, input }) => {
				const value = stacksOf(ctx).env.reveal(input.name, input.key);
				auditStack(ctx, "stack.secret.reveal", `${input.name} ${input.key}`);
				return { value };
			}),
	}),

	/** Where the app's own data lies: the system disk or a data disk. */
	data: router({
		places: authedProcedure
			.output(StackDataView.shape.places)
			.query(({ ctx }) => dataOfApps(ctx).places()),
		get: authedProcedure
			.input(StackRefInput)
			.output(StackDataView)
			.query(({ ctx, input }) => dataOfApps(ctx).view(input.name)),
		/** Without a job there was nothing to copy: only the place for later data changed. */
		move: authedProcedure
			.input(MoveStackDataInput)
			.output(z.object({ jobId: JobId.nullable() }))
			.mutation(async ({ ctx, input }) => {
				const data = dataOfApps(ctx);
				const { jobId, from } = await data.move(input);
				const names = from.map((place) => data.moves.nameOf(place));
				auditStack(
					ctx,
					"stack.data.move",
					`${input.name}${names.length > 0 ? ` from ${names.join(", ")}` : ""} to ${data.moves.nameOf(input.to)}`,
				);
				return { jobId: jobId as JobId | null };
			}),
		/** The copies no app uses any more, those of deleted apps too. */
		copies: authedProcedure
			.output(z.array(StackOldData))
			.query(({ ctx }) => dataOfApps(ctx).copies()),
		/** Ends a move that is not over. Deletes nothing: the place the app does not use goes on the list of old copies. */
		endMove: authedProcedure
			.input(StackRefInput)
			.output(
				z.object({
					uses: z.array(z.string()),
					listed: z.array(z.string()),
				}),
			)
			.mutation(async ({ ctx, input }) => {
				const data = dataOfApps(ctx);
				const { uses, listed } = await data.endMove(input.name);
				const names = (at: typeof uses) =>
					at.map((place) => data.moves.nameOf(place));
				auditStack(
					ctx,
					"stack.data.endMove",
					`${input.name}: uses ${names(uses).join(", ") || "nothing"}, listed ${names(listed).join(", ") || "nothing"}`,
				);
				return { uses: names(uses), listed: names(listed) };
			}),
		/**
		 * The app goes on with its other copy while the disk with its data is away. Deletes and starts nothing. No tool of the Assistant or of
		 * a token calls this.
		 */
		useOther: authedProcedure
			.input(StackRefInput)
			.output(z.object({ place: z.string() }))
			.mutation(async ({ ctx, input }) => {
				const data = dataOfApps(ctx);
				const { place } = await data.useOther(input.name);
				const name = data.moves.nameOf(place);
				auditStack(ctx, "stack.data.useOther", `${input.name} on ${name}`);
				return { place: name };
			}),
		/** For good; no job for one that is only taken off the list. No tool of the Assistant or of a token calls this. */
		deleteCopy: authedProcedure
			.input(StackDataCopyInput)
			.output(z.object({ jobId: JobId.nullable() }))
			.mutation(async ({ ctx, input }) => {
				const data = dataOfApps(ctx);
				const { jobId, old } = await data.deleteCopy(input.id);
				auditStack(
					ctx,
					"stack.data.deleteCopy",
					`${old.stackName} ${pieceName(old)} on ${data.moves.nameOf(old.place)}${jobId === null ? ", taken off the list" : ""}`,
				);
				return { jobId: jobId as JobId | null };
			}),
	}),

	storage: router({
		list: authedProcedure
			.input(StackRefInput)
			.output(StackStorage)
			.query(({ ctx, input }) => mountsOf(ctx).list(input.name)),
		// Applies on the next deploy; the folder of a NAS share is checked here and again when the stack starts.
		addMount: authedProcedure
			.input(AddMountInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				// A bind, a NAS folder or an NFS volume reaches outside the stack folder; a plain named volume does not.
				// folders and shares of a stack on another box come with its files
				ctx.services.stacks?.refuseElsewhere(input.name, BOX_TEXT.files);
				await mountsOf(ctx).add(input);
				auditStack(
					ctx,
					input.kind === "nas" ? "stack.mount.nas" : "stack.mount.add",
					`${input.name} ${input.service} ${input.target}`,
				);
				return { ok: true as const };
			}),
		updateMount: authedProcedure
			.input(UpdateMountInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await mountsOf(ctx).update(input);
				auditStack(
					ctx,
					"stack.mount.update",
					`${input.name} ${input.service} ${input.target} -> ${input.newTarget}`,
				);
				return { ok: true as const };
			}),
		removeMount: authedProcedure
			.input(RemoveMountInput)
			.output(Ok)
			.mutation(async ({ ctx, input }) => {
				await mountsOf(ctx).remove(input);
				auditStack(
					ctx,
					"stack.mount.remove",
					`${input.name} ${input.service} ${input.target}`,
				);
				return { ok: true as const };
			}),
	}),

	git: router({
		// The host key and the head come back; the key file, the token and the git output never do.
		testAccess: authedProcedure
			.input(GitAccessInput)
			.output(GitAccessResult)
			.mutation(async ({ ctx, input }) => {
				const result = await gitOf(ctx).testAccess(input);
				// "trust-host" only when this call recorded a host key; a refused or unneeded trust is an ordinary test
				auditStack(
					ctx,
					result.hostKey?.recorded ? "stack.git.trust-host" : "stack.git.test",
					input.name ?? new URL(input.url).host,
				);
				return result;
			}),
		deployKey: authedProcedure
			.input(GitDeployKeyInput)
			.output(GitDeployKeyResult)
			.mutation(({ ctx, input }) => {
				const result = gitOf(ctx).deployKey(input);
				auditStack(ctx, "stack.git.deploy-key", input.name ?? "draft");
				return result;
			}),
		// The wizard was closed or left: the key it made goes. Takes only a draft's id, never a stack's key.
		dropDraftKey: authedProcedure
			.input(GitDropDraftKeyInput)
			.mutation(({ ctx, input }) => {
				gitOf(ctx).dropDraftKey(input);
				auditStack(ctx, "stack.git.deploy-key.drop", "draft");
			}),
		// Asked hourly while the wizard is open. It only puts off the sweep of a draft that exists, so it is not audited.
		keepDraftKey: authedProcedure
			.input(GitDropDraftKeyInput)
			.mutation(({ ctx, input }) => {
				gitOf(ctx).keepDraftKey(input);
			}),
		regenerateWebhookSecret: authedProcedure
			.input(StackRefInput)
			.output(WebhookSecretResult)
			.mutation(({ ctx, input }) => {
				const result = gitOf(ctx).regenerateWebhookSecret(input.name);
				auditStack(ctx, "stack.git.webhook-secret", input.name);
				return result;
			}),
		pullNow: authedProcedure
			.input(StackRefInput)
			.output(PullNowResult)
			.mutation(async ({ ctx, input }) => {
				const result = await gitOf(ctx).pullNow(input.name);
				auditStack(ctx, "stack.git.pull", input.name);
				return result;
			}),
		// Removes the deploy key, the webhook and the polling and keeps the checked-out files as a directory stack:
		// a change of what runs and of who may trigger it, so it needs a signed-in session. Nothing is deployed or stopped.
		detach: authedProcedure
			.input(DetachGitInput)
			.output(DetachGitResult)
			.mutation(async ({ ctx, input }) => {
				const result = await stacksOf(ctx).detachFromGit(input);
				const failed = result.warnings.length;
				auditStack(
					ctx,
					"stack.git.detach",
					`${input.name}${failed > 0 ? ` (${failed} clean-up step${failed === 1 ? "" : "s"} failed)` : ""}`,
				);
				return result;
			}),
	}),

	publishing: router({
		get: authedProcedure
			.input(StackRefInput)
			.output(Exposure)
			.query(({ ctx, input }) => publishingOf(ctx).get(input.name)),
		addInternal: authedProcedure
			.input(InternalAddInput)
			.output(Exposure)
			.mutation(async ({ ctx, input }) => {
				const log = () =>
					auditStack(
						ctx,
						"stack.publishing.internal",
						`${input.name} ${input.label}`,
					);
				const result = await publishingOf(ctx)
					.addInternal(input, { allow: allowOpening(ctx, input.widen) })
					.catch(onNotLive(log));
				log();
				return result;
			}),
		updateInternal: authedProcedure
			.input(InternalUpdateInput)
			.output(Exposure)
			.mutation(async ({ ctx, input }) => {
				// Only switching a name off, and nothing else in the same call, is free; any other change can make a name
				// reachable or wider.
				const { name: _name, id: _id, widen, enabled, ...changes } = input;
				const onlySwitchOff =
					enabled === false &&
					Object.values(changes).every((v) => v === undefined);
				const log = (label: string) =>
					auditStack(
						ctx,
						onlySwitchOff
							? "stack.publishing.internal-off"
							: "stack.publishing.internal-update",
						`${input.name} ${label}`,
					);
				const result = await publishingOf(ctx)
					.updateInternal(input, { allow: allowOpening(ctx, widen) })
					.catch(onNotLive((route) => log(route.label)));
				log(result.internal.find((n) => n.id === input.id)?.label ?? input.id);
				return result;
			}),
		removeInternal: authedProcedure
			.input(InternalRemoveInput)
			.output(Exposure)
			.mutation(async ({ ctx, input }) => {
				const label =
					(await publishingOf(ctx).get(input.name)).internal.find(
						(n) => n.id === input.id,
					)?.label ?? input.id;
				const result = await publishingOf(ctx).removeInternal(input, {
					allow: allowOpening(ctx, input.widen),
				});
				auditStack(
					ctx,
					"stack.publishing.internal-remove",
					`${input.name} ${label}`,
				);
				return result;
			}),
		setDirect: authedProcedure
			.input(SetDirectInput)
			.output(Exposure)
			.mutation(async ({ ctx, input }) => {
				ctx.services.stacks?.assertShown(input.name, input.id);
				const result = await publishingOf(ctx).setDirect(input, {
					allow: allowOpening(ctx, input.widen),
				});
				auditStack(
					ctx,
					input.enabled
						? "stack.publishing.direct"
						: "stack.publishing.direct-off",
					`${input.name} ${input.hostPort}`,
				);
				return result;
			}),
		setLanAccess: authedProcedure
			.input(SetLanAccessInput)
			.output(Exposure)
			.mutation(async ({ ctx, input }) => {
				ctx.services.stacks?.assertShown(input.name, input.id);
				const result = await publishingOf(ctx).setLanAccess(input);
				auditStack(
					ctx,
					input.enabled
						? "stack.publishing.lan-on"
						: "stack.publishing.lan-off",
					input.name,
				);
				return result;
			}),
		hostnames: router({
			add: authedProcedure
				.input(HostnameAddInput)
				.output(Exposure)
				.mutation(async ({ ctx, input }) => {
					ctx.services.stacks?.assertWeb(input.name);
					const view = await cloudflareOf(ctx).addHostname(
						input.name,
						input.spec,
						{ allow: allowOpening(ctx, input.widen) },
					);
					auditStack(ctx, "stack.publishing.hostname-add", view.hostname);
					return publishingOf(ctx).get(input.name);
				}),
			update: authedProcedure
				.input(HostnameUpdateInput)
				.output(Exposure)
				.mutation(async ({ ctx, input }) => {
					const cloudflare = cloudflareOf(ctx);
					// before anything is changed: a machine's name (or the panel's) is not edited through a stack
					const stack = cloudflare.stackNameOfHostname(input.id);
					const allow = publicNameSteps(ctx, input);
					const view = await cloudflare.updateHostname(input, { allow });
					auditStack(ctx, "stack.publishing.hostname-update", view.hostname);
					return publishingOf(ctx).get(stack);
				}),
			remove: authedProcedure
				.input(HostnameRemoveInput)
				.output(Exposure)
				.mutation(async ({ ctx, input }) => {
					const cloudflare = cloudflareOf(ctx);
					const stack = cloudflare.stackNameOfHostname(input.id);
					await cloudflare.removeHostname(input.id, {
						allow: allowOpening(ctx, input.widen),
					});
					auditStack(ctx, "stack.publishing.hostname-remove", input.id);
					return publishingOf(ctx).get(stack);
				}),
			takeOver: authedProcedure
				.input(HostnameRemoveInput)
				.output(Exposure)
				.mutation(async ({ ctx, input }) => {
					const cloudflare = cloudflareOf(ctx);
					const stack = cloudflare.stackNameOfHostname(input.id);
					const view = await cloudflare.takeOver(input.id);
					auditStack(ctx, "stack.publishing.hostname-takeover", view.hostname);
					return publishingOf(ctx).get(stack);
				}),
			test: authedProcedure
				.input(HostnameTestInput)
				.output(HostnameTestResult)
				.mutation(({ ctx, input }) => {
					const cloudflare = cloudflareOf(ctx);
					// only a stack's own name is probed here, as for the other procedures
					cloudflare.stackNameOfHostname(input.id);
					return cloudflare.test(input.id);
				}),
		}),
	}),

	paths: router({
		browse: authedProcedure
			.input(PathBrowseInput)
			.output(z.array(PathEntry))
			.query(({ ctx, input }) => stacksOf(ctx).browse(input.dir)),
	}),
});

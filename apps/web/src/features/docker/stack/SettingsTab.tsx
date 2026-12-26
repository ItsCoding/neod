import {
	type AutoDeploy,
	BOX_TEXT,
	type RestartPolicy,
	type StackDetail,
	type StackSettingsPatch,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { DONE, NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChangedMeanwhile } from "@/components/ui/changed-meanwhile";
import { Dialog } from "@/components/ui/dialog";
import {
	CopyField,
	Field,
	FieldGroup,
	Input,
	SecretField,
	Select,
	Switch,
	Textarea,
} from "@/components/ui/fields";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import { FullAccessOnly } from "@/features/access/FullAccessOnly";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatAgo, stackHref } from "@/features/docker/format";
import {
	type HostKeyAsk,
	HostKeyConfirm,
	needsHostKeyConfirm,
} from "@/features/docker/HostKeyConfirm";
import {
	stackDetailKey,
	stacksKey,
	useDockerFeatures,
} from "@/features/docker/queries";
import { DeleteStackDialog } from "@/features/docker/stack/DeleteStackDialog";
import { DetachGitDialog } from "@/features/docker/stack/DetachGitDialog";
import { stackBox } from "@/features/docker/stack-box";
import { TagEditor } from "@/features/docker/TagEditor";
import { messageOf, useStackAction } from "@/features/docker/useStacks";
import { useReplace } from "@/features/machines/chrome";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { useKeepMounted } from "@/lib/window";
import { SleepCard } from "./SleepCard";

type Limits = Record<string, { cpus: string; mem: string }>;

type Form = {
	tags: string[];
	description: string;
	branch: string;
	composePath: string;
	autoMode: AutoDeploy["mode"];
	pollMinutes: AutoDeploy["pollMinutes"];
	restartPolicy: RestartPolicy;
	pre: string;
	post: string;
	limits: Limits;
};

const toForm = (s: StackDetail): Form => ({
	tags: s.tags,
	description: s.description,
	branch: s.sourceSpec.kind === "git" ? s.sourceSpec.branch : "",
	composePath: s.sourceSpec.kind === "git" ? s.sourceSpec.composePath : "",
	autoMode: s.autoDeploy.mode,
	pollMinutes: s.autoDeploy.pollMinutes,
	restartPolicy: s.restartPolicy,
	pre: s.hooks.pre,
	post: s.hooks.post,
	limits: Object.fromEntries(
		s.services.map((svc) => {
			const l = s.limits[svc.name];
			return [
				svc.name,
				{
					cpus: l?.cpus === null || l?.cpus === undefined ? "" : String(l.cpus),
					mem:
						l?.memoryMiB === null || l?.memoryMiB === undefined
							? ""
							: String(l.memoryMiB),
				},
			];
		}),
	),
});

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/** Only the settings that differ from the stack as stored (`stacks.settings.update` takes a patch). */
export function changedPatch(
	stack: StackDetail,
	form: Form,
): StackSettingsPatch {
	const base = toForm(stack);
	const patch: StackSettingsPatch = {};
	if (!same(form.tags, base.tags)) patch.tags = form.tags;
	if (form.description !== base.description)
		patch.description = form.description;
	if (stack.sourceSpec.kind === "git") {
		if (form.branch !== base.branch) patch.branch = form.branch;
		if (form.composePath !== base.composePath)
			patch.composePath = form.composePath;
	}
	if (form.autoMode !== base.autoMode || form.pollMinutes !== base.pollMinutes)
		patch.autoDeploy = { mode: form.autoMode, pollMinutes: form.pollMinutes };
	if (form.restartPolicy !== base.restartPolicy)
		patch.restartPolicy = form.restartPolicy;
	if (form.pre !== base.pre || form.post !== base.post)
		patch.hooks = { pre: form.pre, post: form.post };
	if (!same(form.limits, base.limits)) {
		patch.limits = Object.fromEntries(
			Object.entries(form.limits).map(([name, l]) => [
				name,
				{
					cpus: l.cpus.trim() === "" ? null : Number(l.cpus),
					memoryMiB: l.mem.trim() === "" ? null : Math.round(Number(l.mem)),
				},
			]),
		);
	}
	return patch;
}

function limitsProblem(form: Form): string | undefined {
	for (const [name, l] of Object.entries(form.limits)) {
		if (l.cpus.trim() !== "" && !(Number(l.cpus) > 0))
			return `The CPU limit of ${name} must be a number above 0.`;
		if (l.mem.trim() !== "" && !(Number(l.mem) > 0))
			return `The memory limit of ${name} must be a number above 0.`;
	}
	return undefined;
}

/** What is not there yet for a stack on another box: each switch off, with the reason. */
function NotOnBox({
	name,
	thisName,
	address,
	port,
}: {
	name: string;
	thisName: string;
	address: string;
	port: number | null;
}) {
	const rows = [
		{
			label: "Update automatically",
			what: "neod pulls newer images and redeploys at night.",
			why: BOX_TEXT.auto(name),
		},
		{
			label: "Back up before an update",
			what: "Takes a backup of the volumes first.",
			why: BOX_TEXT.backups(name),
		},
		{
			label: "Sleep when idle",
			what: "Stops the stack after a while without use and wakes it on a visit.",
			why: BOX_TEXT.web(name, address, port),
		},
		{
			label: "Hooks",
			what: "Commands that run before or after a deploy.",
			why: BOX_TEXT.hooks(thisName),
		},
	];
	return (
		<Card title={`Not on ${name} yet`}>
			<div className="stack-16">
				{rows.map((row) => (
					<Switch
						key={row.label}
						label={row.label}
						desc={
							<>
								{row.what}
								<span className="dkr-why">{row.why}</span>
							</>
						}
						checked={false}
						disabled
						onChange={() => {}}
					/>
				))}
			</div>
		</Card>
	);
}

const POLL_OPTIONS = [
	{ value: "1", label: "every minute" },
	{ value: "5", label: "every 5 minutes" },
	{ value: "15", label: "every 15 minutes" },
	{ value: "60", label: "every hour" },
];

export function SettingsTab({ stack }: { stack: StackDetail }) {
	const features = useDockerFeatures();
	const toast = useToast();
	const queryClient = useQueryClient();
	const replace = useReplace();
	const act = useStackAction();
	const retry = useRetryAfterConfirm();
	const boxes = useMachineBoxes(stack.box !== undefined);
	const far = stackBox(stack, boxes);
	const label = far ? `${stack.name} on ${far.name}` : stack.name;
	// What is read again shows in what was not typed in (and is never saved back over it); typed fields stay.
	const followed = useFollowing<Form>(toForm(stack));
	const form = followed.value;
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const [deleting, setDeleting] = useState(false);
	const [takeDown, setTakeDown] = useState(false);
	const [detaching, setDetaching] = useState(false);
	const [secret, setSecret] = useState<{ url: string; secret: string } | null>(
		null,
	);
	const [testing, setTesting] = useState(false);
	const [hostKey, setHostKey] = useState<HostKeyAsk | null>(null);

	const patch = changedPatch(stack, form);
	const dirty = Object.keys(patch).length > 0;
	useKeepMounted(dirty);
	const problem = limitsProblem(form);
	const set = (p: Partial<Form>) => followed.set((prev) => ({ ...prev, ...p }));
	const spec = stack.sourceSpec;
	const git = spec.kind === "git";

	const save = async () => {
		if (problem) {
			setError(problem);
			return;
		}
		setSaving(true);
		setError(undefined);
		try {
			await retry(() =>
				trpcClient.stacks.settings.update.mutate({
					name: stack.name,
					id: stack.id,
					patch,
				}),
			);
			followed.saved(form);
			void queryClient.invalidateQueries({
				queryKey: stackDetailKey(stack.name),
			});
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			toast(far ? `Settings of ${label} saved` : "Settings saved", {
				kind: "success",
				sub: "Restart policy and limits apply on the next redeploy",
			});
		} catch (cause) {
			setError(messageOf(cause, "The settings could not be saved."));
		} finally {
			setSaving(false);
		}
	};

	// `trust` (the fingerprints on screen) only ever comes from the click on "Trust this host key and test again"
	const testAccess = async (trust: string[] | null = null) => {
		if (spec.kind !== "git") return;
		setTesting(true);
		setHostKey(null);
		try {
			const result = await trpcClient.stacks.git.testAccess.mutate({
				url: spec.url,
				branch: form.branch || spec.branch,
				auth: spec.auth,
				allowLan: spec.allowLan,
				name: stack.name,
				...(trust ? { trustHost: true, trustFingerprints: trust } : {}),
			});
			if (needsHostKeyConfirm(result)) {
				setHostKey(result.hostKey);
				return;
			}
			toast(result.ok ? "Repository reachable" : "Repository not reachable", {
				kind: result.ok ? "success" : "error",
				sub: result.ok
					? (result.head ?? undefined)
					: (result.error ?? undefined),
			});
		} catch (cause) {
			toast.error(`Could not test the repository of ${stack.name}`, cause);
		} finally {
			setTesting(false);
		}
	};

	const regenerate = async () => {
		try {
			const result = await retry(() =>
				trpcClient.stacks.git.regenerateWebhookSecret.mutate({
					name: stack.name,
				}),
			);
			setSecret(result);
			void queryClient.invalidateQueries({
				queryKey: stackDetailKey(stack.name),
			});
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				toast.error("Could not make a new webhook secret", cause);
		}
	};

	const autoOn = form.autoMode !== "manual";
	const webhookAllowed = features.tunnel;

	return (
		<div className="dkr-settings">
			<FieldGroup title="General" desc="Name, tags and a note for yourself.">
				<div className="stack-16">
					<Field
						label="Stack name"
						htmlFor="set-name"
						help="The name is the compose project name; it cannot change because renaming would orphan the stack's volumes. Use “Duplicate” to start a copy under another name."
					>
						<Input id="set-name" mono value={stack.name} disabled readOnly />
					</Field>
					<Field label="Tags" htmlFor="set-tags">
						<TagEditor
							id="set-tags"
							tags={form.tags}
							onChange={(tags) => set({ tags })}
							suggestions={[]}
						/>
					</Field>
					<Field label="Description" htmlFor="set-desc" optional>
						<Input
							id="set-desc"
							value={form.description}
							maxLength={500}
							onChange={(e) => set({ description: e.target.value })}
						/>
					</Field>
				</div>
			</FieldGroup>

			<FieldGroup
				title="Source"
				desc="Where the compose file comes from."
				footer={
					git ? (
						<>
							<span>
								<Icon name="git" size="sm" /> Branch and compose path apply on
								the next pull.
							</span>
							<span className="row g8">
								<Button
									size="sm"
									icon="plug"
									loading={testing}
									onClick={() => void testAccess()}
								>
									Test access
								</Button>
								<Button
									size="sm"
									variant="ghost"
									onClick={() => setDetaching(true)}
								>
									Detach from git…
								</Button>
								<Button size="sm" variant="ghost" asChild>
									<NavLink href={stackHref(stack.name, "compose")}>
										Compose tab
									</NavLink>
								</Button>
							</span>
						</>
					) : undefined
				}
			>
				{git ? (
					<Kv
						compact
						items={[
							{ k: "Type", value: "Git" },
							{ k: "Repository", value: spec.url, mono: true, copy: spec.url },
							{
								k: "Branch",
								value: (
									<div className="dkr-inl">
										<Input
											aria-label="Branch"
											mono
											value={form.branch}
											onChange={(e) => set({ branch: e.target.value })}
										/>
									</div>
								),
							},
							{
								k: "Compose path",
								value: (
									<div className="dkr-inl">
										<Input
											aria-label="Compose path"
											mono
											value={form.composePath}
											onChange={(e) => set({ composePath: e.target.value })}
										/>
									</div>
								),
							},
							{
								k: "Deployed commit",
								value: stack.gitCommit ?? "none yet",
								mono: true,
							},
							{
								k: "Deploy key",
								value: stack.deployKey ? (
									<div className="dkr-inl">
										<CopyField
											value={stack.deployKey.publicKey}
											label="Public key"
										/>
										<div className="help">
											Fingerprint{" "}
											<span className="mono">
												{stack.deployKey.fingerprint}
											</span>{" "}
											<Badge kind="outline" sq>
												read-only
											</Badge>
											. Add the public key as a <b>read-only deploy key</b> in
											the repository (GitHub: Settings › Deploy keys), then
											“Test access”.
										</div>
									</div>
								) : (
									<span className="dim">
										{spec.auth === "deployKey" ? "not created yet" : "none"}
									</span>
								),
							},
						]}
					/>
				) : spec.kind === "directory" ? (
					<Kv
						compact
						items={[
							{ k: "Type", value: "Directory" },
							{ k: "Directory", value: spec.path, mono: true, copy: spec.path },
							{ k: "Compose file", value: spec.composeFile, mono: true },
							{ k: "Services", value: String(stack.services.length) },
						]}
					/>
				) : (
					<Kv
						compact
						items={[
							{ k: "Type", value: "Compose file" },
							{
								k: "Stored at",
								value: stack.composeFile,
								mono: true,
								copy: stack.composeFile,
							},
							{ k: "Services", value: String(stack.services.length) },
						]}
					/>
				)}
				{git && hostKey ? (
					<HostKeyConfirm
						hostKey={hostKey}
						busy={testing}
						onConfirm={(shown) => void testAccess(shown)}
						onRetest={() => void testAccess()}
					/>
				) : null}
			</FieldGroup>

			{far ? (
				<NotOnBox
					name={far.name}
					thisName={far.thisName}
					address={far.box?.address ?? ""}
					port={
						far.box &&
						stack.directPort &&
						!stack.directPending &&
						stack.deployedRev !== null
							? Number(stack.directPort)
							: null
					}
				/>
			) : git ? (
				<FieldGroup
					title="Auto-deploy"
					desc={`Redeploy when new commits appear on ${form.branch || spec.branch}.`}
				>
					<div className="stack-16">
						<Switch
							label="Deploy new commits automatically"
							desc="Pulls, validates the compose file and redeploys. A new risky setting waits for your approval."
							checked={autoOn}
							onChange={(e) =>
								set({ autoMode: e.target.checked ? "poll" : "manual" })
							}
						/>
						{autoOn ? (
							<div className="dkr-autoset">
								{webhookAllowed ? (
									<Field label="Trigger" htmlFor="auto-mode">
										<Select
											id="auto-mode"
											value={form.autoMode}
											options={[
												{ value: "poll", label: "Poll" },
												{ value: "webhook", label: "Webhook" },
											]}
											onChange={(e) =>
												set({ autoMode: e.target.value as AutoDeploy["mode"] })
											}
										/>
									</Field>
								) : null}
								{form.autoMode === "poll" ? (
									<Field label="Check every" htmlFor="auto-int">
										<Select
											id="auto-int"
											value={String(form.pollMinutes)}
											options={POLL_OPTIONS}
											onChange={(e) =>
												set({
													pollMinutes: Number(
														e.target.value,
													) as AutoDeploy["pollMinutes"],
												})
											}
										/>
									</Field>
								) : (
									<div className="field">
										<span className="label">Webhook URL</span>
										<CopyField
											label="Webhook URL"
											value={
												secret?.url ??
												stack.webhook?.url ??
												"Save to create the URL"
											}
										/>
										<div className="help">
											Add it as a push webhook in the repository (content type
											JSON). Requests are verified with a shared secret.
											{stack.webhook?.lastDelivery
												? ` Last delivery ${formatAgo(stack.webhook.lastDelivery)}.`
												: " No delivery yet."}
										</div>
										<div className="row g8 mt8">
											<Button
												size="sm"
												variant="ghost"
												icon="refresh"
												onClick={() => void regenerate()}
											>
												Regenerate secret
											</Button>
										</div>
									</div>
								)}
								{stack.poll ? (
									<p className="help">
										Last check{" "}
										{stack.poll.lastCheck
											? formatAgo(stack.poll.lastCheck)
											: "never"}
										{stack.poll.error ? ` · ${stack.poll.error}` : ""}
									</p>
								) : null}
							</div>
						) : null}
					</div>
				</FieldGroup>
			) : (
				<FieldGroup
					title="Auto-deploy"
					desc="Redeploy automatically when the source changes."
				>
					<div className="dkr-na">
						<Icon name="git" size="lg" />
						<div>
							<b>Needs a git source</b>
							<span>
								Inline and directory stacks are deployed on demand. Create a
								stack from a repository to deploy on push or on a schedule.
							</span>
						</div>
					</div>
				</FieldGroup>
			)}

			<FieldGroup
				title="Defaults"
				desc="Applied to services that do not set their own."
			>
				<Field
					label="Restart policy"
					htmlFor="set-restart"
					help="unless-stopped brings the stack back after a reboot but respects a manual stop."
				>
					<Select
						id="set-restart"
						value={form.restartPolicy}
						options={[
							{ value: "compose", label: "as in the compose file" },
							{
								value: "unless-stopped",
								label: "unless-stopped (recommended)",
							},
							{ value: "always", label: "always" },
							{ value: "on-failure", label: "on-failure" },
						]}
						onChange={(e) =>
							set({ restartPolicy: e.target.value as RestartPolicy })
						}
					/>
				</Field>
			</FieldGroup>

			<details className="dkr-details dkr-adv">
				<summary>
					<Icon name="chevron-right" size="sm" />
					Advanced
					<span>{far ? "resource limits" : "hooks and resource limits"}</span>
				</summary>
				<div className="dkr-adv-b">
					{far ? null : stack.withheld ? (
						<FullAccessOnly>
							The deploy hooks are shown only with full access.
						</FullAccessOnly>
					) : (
						<FieldGroup
							title="Deploy hooks"
							desc="Shell commands run on the host as the neo user around each deploy. A non-zero exit of the pre-deploy hook aborts the deploy."
						>
							<div className="stack-16">
								<Field label="Pre-deploy" htmlFor="hook-pre">
									<Textarea
										id="hook-pre"
										mono
										rows={3}
										value={form.pre}
										placeholder="# e.g. pg_dump before schema changes"
										onChange={(e) => set({ pre: e.target.value })}
									/>
								</Field>
								<Field label="Post-deploy" htmlFor="hook-post">
									<Textarea
										id="hook-post"
										mono
										rows={3}
										value={form.post}
										placeholder="# e.g. warm caches, notify"
										onChange={(e) => set({ post: e.target.value })}
									/>
								</Field>
							</div>
						</FieldGroup>
					)}
					<FieldGroup
						title="Resource limits"
						desc="Cap what each service may use. Empty means no limit."
					>
						<div className="dkr-limits">
							<div className="dkr-limits-h">
								<span>Service</span>
								<span>CPU (cores)</span>
								<span>Memory (MB)</span>
							</div>
							{Object.entries(form.limits).map(([name, l]) => (
								<div className="dkr-limits-r" key={name}>
									<b className="mono">{name}</b>
									<Input
										mono
										inputMode="decimal"
										aria-label={`CPU limit for ${name}`}
										placeholder="no limit"
										value={l.cpus}
										onChange={(e) =>
											set({
												limits: {
													...form.limits,
													[name]: { ...l, cpus: e.target.value },
												},
											})
										}
									/>
									<Input
										mono
										inputMode="numeric"
										aria-label={`Memory limit for ${name}`}
										placeholder="no limit"
										value={l.mem}
										onChange={(e) =>
											set({
												limits: {
													...form.limits,
													[name]: { ...l, mem: e.target.value },
												},
											})
										}
									/>
								</div>
							))}
						</div>
					</FieldGroup>
				</div>
			</details>

			{far ? null : <SleepCard name={stack.name} />}
			<Card tone="bad" title="Danger zone" className="dkr-danger">
				<div className="dkr-danger-r">
					<div>
						<b>Stop and remove containers</b>
						<span>
							Containers and networks are removed. Volumes, mounts and the stack
							definition are kept; start it again any time.
						</span>
					</div>
					<Button
						icon="stop"
						disabled={stack.state === "stopped"}
						disabledReason={far?.away}
						onClick={() => setTakeDown(true)}
					>
						Take down
					</Button>
				</div>
				<div className="dkr-danger-r">
					<div>
						<b>Delete stack</b>
						<span>
							{far
								? "Removes the stack, its compose file and environment. Optionally the volumes too."
								: "Removes the stack, its compose file, environment and tunnel hostnames. Optionally the volumes too."}
						</span>
					</div>
					<Button
						variant="danger"
						icon="trash"
						disabledReason={far?.removed ? undefined : far?.away}
						onClick={() => setDeleting(true)}
					>
						Delete stack…
					</Button>
				</div>
			</Card>

			<ChangedMeanwhile show={followed.meanwhile} onLoad={followed.load} />

			<div className="actionbar">
				<span className="dkr-savehint">
					{dirty ? (
						<>
							<Icon name="alert-circle" size="sm" />
							Unsaved changes
						</>
					) : (
						<>
							<Icon name="check-circle" size="sm" />
							All changes saved
						</>
					)}
				</span>
				<span className="grow" />
				{error ? (
					<span className="err" role="alert">
						{error}
					</span>
				) : null}
				<Button variant="ghost" disabled={!dirty} onClick={followed.load}>
					Discard
				</Button>
				<Button
					variant="primary"
					disabled={!dirty || saving}
					loading={saving}
					onClick={() => void save()}
				>
					Save
				</Button>
			</div>

			{takeDown ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setTakeDown(false)}
					title={`Take down ${label}?`}
					icon="stop"
					size="sm"
					footer={
						<>
							<Button onClick={() => setTakeDown(false)}>Cancel</Button>
							<Button
								variant="primary"
								onClick={() => {
									setTakeDown(false);
									void act(stack.name, "down");
								}}
							>
								Take down
							</Button>
						</>
					}
				>
					<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
						Containers and networks are removed. Volumes and mounts stay, so
						starting the stack again restores everything.
					</p>
				</Dialog>
			) : null}
			{detaching ? (
				<DetachGitDialog
					stack={stack}
					open
					onOpenChange={(open) => !open && setDetaching(false)}
				/>
			) : null}
			{deleting ? (
				<DeleteStackDialog
					name={stack.name}
					source={stack.source}
					ownFolder={stack.ownFolder}
					far={far}
					open
					onOpenChange={(open) => !open && setDeleting(false)}
					onDeleted={() => replace("/docker", DONE)}
				/>
			) : null}
			{secret ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setSecret(null)}
					title="New webhook secret"
					subtitle="Shown once. Put it in the repository's webhook settings."
					icon="key"
					size="sm"
					footer={
						<Button variant="primary" onClick={() => setSecret(null)}>
							Done
						</Button>
					}
				>
					<div className="stack-16">
						<Field label="URL" htmlFor="wh-url">
							<CopyField label="Webhook URL" value={secret.url} />
						</Field>
						<Field label="Secret" htmlFor="wh-secret">
							<SecretField
								id="wh-secret"
								label="Webhook secret"
								readOnly
								value={secret.secret}
							/>
						</Field>
						<Banner kind="warn" title="The old URL stopped working">
							Update it in the repository's webhook settings.
						</Banner>
					</div>
				</Dialog>
			) : null}
		</div>
	);
}

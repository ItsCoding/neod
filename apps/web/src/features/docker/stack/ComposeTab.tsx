import type { Revision, StackDetail } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { FullAccessOnly, useViewLevel } from "@/features/access/FullAccessOnly";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatWhen, terminalHref } from "@/features/docker/format";
import { waitsForApproval } from "@/features/docker/JobLog";
import {
	revisionsKey,
	stackDetailKey,
	useRevisions,
} from "@/features/docker/queries";
import { TRIGGER_TEXT } from "@/features/docker/StacksTable";
import {
	ComposeEditor,
	type EditorHandle,
	ProblemList,
} from "@/features/docker/stack/ComposeEditor";
import { composeKey, DeployDialog } from "@/features/docker/stack/DeployDialog";
import { DeployedDialog } from "@/features/docker/stack/DeployedDialog";
import { DiffView } from "@/features/docker/stack/DiffView";
import { RollbackDialog } from "@/features/docker/stack/RollbackDialog";
import { stackBox } from "@/features/docker/stack-box";
import { messageOf } from "@/features/docker/useStacks";
import {
	diffLines,
	diffStat,
	type EditorIssue,
	formatCompose,
	hunks,
	outlineOf,
	serviceChanges,
	syntaxIssues,
} from "@/features/docker/yaml-tools";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { neoCode } from "@/lib/errors";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";
import { useWindowCloseGuard } from "@/lib/window";

type View = "editor" | "changes" | "history";

function SourceBar({ stack }: { stack: StackDetail }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	// "Pull latest" is a job: the button stays in `loading` until it ends, the end is a toast, and what it changed is read again.
	const [pullJob, setPullJob] = useState<string | null>(null);
	const pull = useMutation({
		mutationFn: () =>
			trpcClient.stacks.git.pullNow.mutate({ name: stack.name }),
		onSuccess: (result) => {
			if (result.jobId) setPullJob(result.jobId);
			else {
				toast("Already up to date", {
					kind: "success",
					sub: result.head ?? undefined,
				});
				void queryClient.invalidateQueries({
					queryKey: composeKey(stack.name),
				});
			}
		},
		onError: (error) =>
			toast.error(`Could not pull ${stack.name} from git`, error),
	});
	useWatchJob(pullJob, {
		invalidate: [
			composeKey(stack.name),
			stackDetailKey(stack.name),
			revisionsKey(stack.name),
		],
		onDone: (job) => {
			setPullJob(null);
			if (waitsForApproval(job))
				toast(`${stack.name} waits for your approval`, {
					kind: "info",
					sub: "neod did not start the new commit. Review and deploy it on this page.",
				});
			else if (job.state === "succeeded")
				toast(`${stack.name} pulled the latest from git`, { kind: "success" });
			else
				toast.error(
					`Could not pull ${stack.name} from git`,
					new Error(job.message || "The job stopped early."),
				);
		},
	});
	const spec = stack.sourceSpec;
	if (spec.kind === "git") {
		return (
			<div className="dkr-srcbar is-git">
				<div className="dkr-srcbar-i">
					<Icon name="git" />
					<div>
						<b>{spec.url.replace(/^(https?|ssh):\/\/(git@)?/, "")}</b>
						<span className="mono">
							{spec.branch} @ {stack.gitCommit ?? "no commit yet"} ·{" "}
							{spec.composePath}
						</span>
					</div>
				</div>
				<div className="dkr-srcbar-a">
					<Button
						size="sm"
						icon="download"
						loading={pull.isPending || pullJob !== null}
						onClick={() => pull.mutate()}
					>
						{pullJob !== null ? "Pulling…" : "Pull latest"}
					</Button>
				</div>
				<div className="dkr-srcbar-n">
					<Icon name="lock" size="xs" />
					Read-only. This file comes from the repository: change it with a
					commit.
				</div>
			</div>
		);
	}
	if (spec.kind === "directory") {
		return (
			<div className="dkr-srcbar">
				<div className="dkr-srcbar-i">
					<Icon name="folder" />
					<div>
						<b className="mono">{stack.composeFile}</b>
						<span>
							Lives in a folder on the host. Change it there, then Deploy.
						</span>
					</div>
				</div>
				<div className="dkr-srcbar-a">
					<Button size="sm" variant="ghost" icon="terminal" asChild>
						<NavLink href={terminalHref({ cwd: stack.projectDir })}>
							Open in Terminal
						</NavLink>
					</Button>
				</div>
			</div>
		);
	}
	return (
		<div className="dkr-srcbar">
			<div className="dkr-srcbar-i">
				<Icon name="file-text" />
				<div>
					<b className="mono">{stack.composeFile}</b>
					<span>
						Inline file stored by neod. Every deploy is saved as a revision.
					</span>
				</div>
			</div>
		</div>
	);
}

function PlanRow({
	k,
	tone,
	names,
	detail,
}: {
	k: string;
	tone: string;
	names: string[];
	detail: string;
}) {
	if (names.length === 0) return null;
	return (
		<div className={`dkr-plan-r is-${tone || "keep"}`}>
			<span className="k">{k}</span>
			<div>
				{names.map((n) => (
					<span key={n} className={`dkr-tag ${tone}`}>
						{n}
					</span>
				))}
			</div>
			<em>{detail}</em>
		</div>
	);
}

/** What a deploy of the draft will touch, per service (the dialog above the risks). */
function DeployPlan({ before, after }: { before: string; after: string }) {
	const ch = serviceChanges(before, after);
	return (
		<div className="dkr-plan">
			<PlanRow
				k="Recreate"
				tone="warn"
				names={ch.changed}
				detail="restarts with the new definition"
			/>
			<PlanRow
				k="Add"
				tone="ok"
				names={ch.added}
				detail="created and started"
			/>
			<PlanRow
				k="Remove"
				tone="bad"
				names={ch.removed}
				detail="stopped and removed"
			/>
			<PlanRow
				k="Keep"
				tone=""
				names={ch.same}
				detail="untouched, keeps running"
			/>
			{ch.topChanged ? (
				<PlanRow
					k="Also"
					tone=""
					names={["volumes / networks / secrets"]}
					detail="top-level definitions changed"
				/>
			) : null}
			{ch.pulls.length ? (
				<p className="help mt8">Pulls: {ch.pulls.join(", ")}</p>
			) : null}
		</div>
	);
}

function HistoryView({
	stack,
	revisions,
	current,
	timeZone,
}: {
	stack: StackDetail;
	revisions: Revision[];
	/** The saved compose text to compare a revision with; without it, the history is only listed. */
	current?: string;
	timeZone?: string;
}) {
	const [comparing, setComparing] = useState<Revision | null>(null);
	const [rolling, setRolling] = useState<Revision | null>(null);
	const old = useQuery({
		queryKey: ["docker", "revision-compose", stack.name, comparing?.rev],
		queryFn: () =>
			trpcClient.stacks.revisionCompose.query({
				name: stack.name,
				rev: comparing?.rev ?? 0,
			}),
		enabled: comparing !== null,
	});
	return (
		<>
			<div className="card tbl-card">
				<div className="card-h">
					<div className="min0">
						<div className="card-title">Revision history</div>
						<div className="card-sub">
							Each deploy is stored. Rolling back redeploys that version of the
							compose file.
						</div>
					</div>
				</div>
				<div className="list">
					{revisions.map((r, i) => (
						<div key={r.rev} className="lrow dkr-rev">
							<span className={`mono dkr-rev-n${i === 0 ? " is-cur" : ""}`}>
								r{r.rev}
							</span>
							<div className="name-2">
								<b>{r.message}</b>
								<span>
									{TRIGGER_TEXT[r.trigger]}
									{r.commit ? ` · ${r.commit}` : ""} ·{" "}
									{formatWhen(r.at, Date.now(), timeZone)}
								</span>
							</div>
							{r.result === "failed" || r.result === "interrupted" ? (
								<Badge kind="error">Failed</Badge>
							) : r.result === "needs-approval" ? (
								<Badge kind="warn">Needs approval</Badge>
							) : (
								<Badge kind={i === 0 ? "info" : "neutral"} sq>
									{i === 0 ? "Current" : "Deployed"}
								</Badge>
							)}
							{i > 0 && current !== undefined ? (
								<div className="row g4">
									<Button
										size="sm"
										variant="ghost"
										onClick={() => setComparing(r)}
									>
										Compare
									</Button>
									<Button size="sm" icon="undo" onClick={() => setRolling(r)}>
										Rollback
									</Button>
								</div>
							) : null}
						</div>
					))}
				</div>
			</div>
			{comparing && current !== undefined ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setComparing(null)}
					title={`r${comparing.rev} → current`}
					subtitle={comparing.message}
					icon="file-text"
					size="lg"
					footer={
						<>
							<Button onClick={() => setComparing(null)}>Close</Button>
							<Button
								variant="primary"
								icon="undo"
								onClick={() => {
									setRolling(comparing);
									setComparing(null);
								}}
							>
								Roll back to r{comparing.rev}
							</Button>
						</>
					}
				>
					{old.data ? (
						<DiffView
							hunks={hunks(diffLines(old.data.text, current), 2)}
							empty="The compose file is identical. Only code or images changed."
						/>
					) : (
						<p className="dim">Reading the revision…</p>
					)}
				</Dialog>
			) : null}
			{rolling ? (
				<RollbackDialog
					name={stack.name}
					revision={rolling}
					timeZone={timeZone}
					onClose={() => setRolling(null)}
				/>
			) : null}
		</>
	);
}

/** The Compose tab where this network may only look at Docker: the file's texts are not asked for, the history stays. */
function ComposeWithheld({ stack }: { stack: StackDetail }) {
	const timeZone = useHostInfo().data?.timeZone;
	const revisions = useRevisions(stack.name);
	return (
		<>
			<SourceBar stack={stack} />
			<FullAccessOnly>
				The compose file, its changes and what gets deployed are shown only with
				full access.
			</FullAccessOnly>
			<HistoryView
				stack={stack}
				revisions={revisions.data ?? []}
				timeZone={timeZone}
			/>
		</>
	);
}

export function ComposeTab({ stack }: { stack: StackDetail }) {
	const withheld = useViewLevel("docker");
	const [typed, setTyped] = useState(false);
	// text that was typed stays on screen, whatever level is read meanwhile
	return withheld && !typed ? (
		<ComposeWithheld stack={stack} />
	) : (
		<ComposeFile stack={stack} onTyped={setTyped} />
	);
}

function ComposeFile({
	stack,
	onTyped,
}: {
	stack: StackDetail;
	/** The editor holds text that was not saved. */
	onTyped: (typed: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	const timeZone = useHostInfo().data?.timeZone;
	const compose = useQuery({
		queryKey: composeKey(stack.name),
		queryFn: () => trpcClient.stacks.compose.get.query({ name: stack.name }),
	});
	const revisions = useRevisions(stack.name);
	const [view, setView] = useState<View>("editor");
	const [draft, setDraft] = useState<string | null>(null);
	const [serverIssues, setServerIssues] = useState<EditorIssue[]>([]);
	const [deploying, setDeploying] = useState<{ changes: boolean } | null>(null);
	const [conflict, setConflict] = useState(false);
	const [showDeployed, setShowDeployed] = useState(false);
	const editor = useRef<EditorHandle>(null);
	const boxes = useMachineBoxes(stack.box !== undefined);
	const far = stackBox(stack, boxes);
	const label = far ? `${stack.name} on ${far.name}` : stack.name;

	const saved = compose.data?.text;
	const readOnly = compose.data?.readOnly ?? stack.source !== "inline";
	// The editor starts from the saved text; a reload (conflict, pull) replaces it while it has no edits of its own.
	const text = draft ?? saved ?? "";
	const dirty = draft !== null && draft !== saved;
	// In a desktop window, closing with unsaved edits asks first (spec 9.1).
	useWindowCloseGuard(
		dirty && !readOnly ? "The compose file has unsaved changes." : null,
	);
	useEffect(() => {
		if (draft !== null && draft === saved) setDraft(null);
	}, [draft, saved]);
	useEffect(() => onTyped(dirty), [dirty, onTyped]);
	useEffect(() => () => onTyped(false), [onTyped]);
	// The saved file the typing began from: a save says so, and a file that moved on since is told, not written over.
	const [from, setFrom] = useState<{ sha256: string; text: string } | null>(
		null,
	);
	const edit = (next: string) => {
		if (draft === null && compose.data)
			setFrom({ sha256: compose.data.sha256, text: compose.data.text });
		setDraft(next);
	};
	const movedOn = dirty && from !== null && saved !== from.text;

	const deployed = compose.data?.deployedText ?? "";
	const ops = useMemo(() => diffLines(deployed, text), [deployed, text]);
	const stat = diffStat(ops);
	const outline = useMemo(() => outlineOf(text), [text]);
	const issues: EditorIssue[] = useMemo(
		() => [...syntaxIssues(text), ...serverIssues],
		[text, serverIssues],
	);
	const errors = issues.filter((i) => i.level === "error");

	const validate = useMutation({
		mutationFn: () =>
			trpcClient.stacks.compose.validate.mutate({ name: stack.name, text }),
		onSuccess: (check) => {
			setServerIssues(
				check.issues.map((i) => ({
					line: i.line ?? 1,
					level: i.severity === "error" ? "error" : "warn",
					message: i.message,
				})),
			);
			const bad = check.issues.filter((i) => i.severity === "error");
			if (bad[0]) {
				toast(`${bad.length} error${bad.length > 1 ? "s" : ""} found`, {
					kind: "error",
					sub: `Line ${bad[0].line ?? 1}: ${bad[0].message}`,
				});
				editor.current?.goto(bad[0].line ?? 1);
			} else {
				toast("Compose file is valid", {
					kind: "success",
					sub: `${check.services.length} service${check.services.length === 1 ? "" : "s"} · compose config passed`,
				});
			}
		},
		onError: (error) => toast.error("Could not check the compose file", error),
	});

	const save = useMutation({
		mutationFn: (sent: string) =>
			retry(() =>
				trpcClient.stacks.compose.save.mutate({
					name: stack.name,
					id: stack.id,
					text: sent,
					baseSha256:
						(draft !== null ? from?.sha256 : undefined) ??
						compose.data?.sha256 ??
						"",
				}),
			),
		// What was saved is where typing starts from now: text typed while the save ran stays an edit on top of it.
		onSuccess: ({ sha256 }, sent) => {
			setConflict(false);
			setFrom({ sha256, text: sent });
			queryClient.setQueryData<typeof compose.data>(
				composeKey(stack.name),
				(now) => (now ? { ...now, sha256, text: sent } : now),
			);
		},
		onError: (error) => {
			if (neoCode(error) === "CONFLICT") setConflict(true);
			else toast.error(`Could not save the compose file of ${label}`, error);
		},
	});

	const reload = async () => {
		setConflict(false);
		setDraft(null);
		await queryClient.invalidateQueries({ queryKey: composeKey(stack.name) });
	};

	const onDeploy = async () => {
		if (errors[0]) {
			toast(
				`Fix ${errors.length} error${errors.length > 1 ? "s" : ""} before deploying`,
				{
					kind: "error",
					sub: `Line ${errors[0].line}: ${errors[0].message}`,
				},
			);
			setView("editor");
			editor.current?.goto(errors[0].line);
			return;
		}
		if (dirty && !readOnly) {
			try {
				await save.mutateAsync(text);
			} catch {
				return;
			}
			await queryClient.invalidateQueries({ queryKey: composeKey(stack.name) });
			await queryClient.invalidateQueries({
				queryKey: stackDetailKey(stack.name),
			});
		}
		setDeploying({ changes: dirty });
	};

	if (compose.isError && !compose.data) {
		return (
			<Banner
				kind="error"
				title="Could not read the compose file"
				action={<RetryButton onClick={() => void compose.refetch()} />}
			>
				{messageOf(compose.error)}
			</Banner>
		);
	}
	if (!compose.data) {
		return <Skeleton kind="block" />;
	}

	const outlineItems = outline.services.map((s) => ({
		label: s.name,
		icon: "container" as const,
		right: `line ${s.line}`,
		onSelect: () => {
			setView("editor");
			editor.current?.goto(s.line);
		},
	}));

	return (
		<>
			<SourceBar stack={stack} />
			{conflict || movedOn ? (
				<div className="mt12 dkr-ban">
					<Banner
						kind="warn"
						title="The file changed on the host"
						action={
							<Button size="sm" onClick={() => void reload()}>
								Reload
							</Button>
						}
					>
						Someone saved a newer version while you were editing. Reload to see
						it; your edits are kept until you do.
					</Banner>
				</div>
			) : null}
			<div className="dkr-cbar">
				<div className="dkr-cbar-l">
					<Segmented
						label="Compose views"
						size="md"
						value={view}
						onValueChange={(v) => setView(v as View)}
						options={[
							{ value: "editor", label: "Editor", icon: "file-text" },
							{
								value: "changes",
								label: "Changes",
								count:
									stat.add + stat.del ? `+${stat.add} −${stat.del}` : undefined,
							},
							{
								value: "history",
								label: "History",
								count: revisions.data?.length,
							},
						]}
					/>
				</div>
				<div className="dkr-cbar-r">
					<span className="dkr-compact-only">
						<Menu
							label="Jump to a service"
							items={outlineItems}
							trigger={
								<Button size="sm" icon="list" aria-label="Jump to a service">
									Services
								</Button>
							}
						/>
					</span>
					{view === "editor" ? (
						<>
							<Button
								size="sm"
								variant="ghost"
								icon="wrench"
								disabled={readOnly}
								onClick={() => edit(formatCompose(text))}
							>
								Format
							</Button>
							<Button
								size="sm"
								variant="ghost"
								icon="check-circle"
								loading={validate.isPending}
								onClick={() => validate.mutate()}
							>
								Validate
							</Button>
						</>
					) : null}
					<Button
						size="sm"
						variant="ghost"
						icon="file-text"
						onClick={() => setShowDeployed(true)}
					>
						What gets deployed
					</Button>
					{/* the file is kept here: it can be saved while its box is away, the deploy waits */}
					{far?.away && dirty && !readOnly ? (
						<Button
							size="sm"
							loading={save.isPending}
							onClick={async () => {
								try {
									await save.mutateAsync(text);
								} catch {
									return;
								}
								await queryClient.invalidateQueries({
									queryKey: composeKey(stack.name),
								});
								await queryClient.invalidateQueries({
									queryKey: stackDetailKey(stack.name),
								});
								toast(`Compose file of ${label} saved`, { kind: "success" });
							}}
						>
							Save
						</Button>
					) : null}
					<Button
						size="sm"
						variant="primary"
						icon="rocket"
						loading={save.isPending}
						disabledReason={far?.away}
						onClick={() => void onDeploy()}
					>
						{dirty ? "Deploy" : "Redeploy"}
					</Button>
				</div>
			</div>
			{view === "editor" ? (
				<>
					<div className="dkr-cmp-grid">
						<div className="dkr-wide-only">
							<aside className="dkr-outline" aria-label="Services outline">
								<h3>
									Services{" "}
									<span className="count">{outline.services.length}</span>
								</h3>
								{outline.services.map((s) => (
									<button
										type="button"
										key={s.name}
										onClick={() => editor.current?.goto(s.line)}
									>
										<i className="mono">
											<Icon name="container" size="sm" />
										</i>
										<span>
											<b>{s.name}</b>
											<em className="mono">{s.image ?? "build: ."}</em>
										</span>
									</button>
								))}
								{outline.volumes.length ? (
									<>
										<h3>
											Volumes{" "}
											<span className="count">{outline.volumes.length}</span>
										</h3>
										{outline.volumes.map((v) => (
											<button
												type="button"
												key={v.name}
												className="is-sm"
												onClick={() => editor.current?.goto(v.line)}
											>
												<i>
													<Icon name="database" size="sm" />
												</i>
												<span>
													<b className="mono">{v.name}</b>
												</span>
											</button>
										))}
									</>
								) : null}
							</aside>
						</div>
						<div className="dkr-cmp-ed">
							<ComposeEditor
								handle={editor}
								value={text}
								onChange={edit}
								readOnly={readOnly}
								issues={issues}
								base={compose.data.deployedText}
								height={480}
								label={stack.composeFile}
							/>
						</div>
					</div>
					<ProblemList
						issues={issues}
						lineCount={text.split("\n").length}
						onGoto={(line) => editor.current?.goto(line)}
					/>
				</>
			) : view === "changes" ? (
				<>
					<div className="dkr-cmp-diff card">
						<div className="dkr-diffcap">
							<b>Changes vs deployed</b>
							<span className="ok-t">+{stat.add}</span>
							<span className="bad-t">−{stat.del}</span>
							<span className="grow" />
							{dirty && !readOnly ? (
								<Button
									size="sm"
									variant="ghost"
									icon="undo"
									onClick={() => setDraft(null)}
								>
									Discard changes
								</Button>
							) : null}
						</div>
						<DiffView
							hunks={hunks(ops, 3)}
							empty={
								readOnly
									? "This stack deploys from outside neod, so changes arrive with the source. Press “Pull latest” to fetch new ones."
									: "Edit the file in the editor and the differences to the running version show up here."
							}
						/>
					</div>
					{dirty || stat.add + stat.del > 0 ? (
						<div className="mt12 dkr-ban">
							<Banner kind="warn" title="Not deployed yet">
								The running containers still use the previous version of this
								file. Press Deploy to apply the changes.
							</Banner>
						</div>
					) : null}
				</>
			) : (
				<HistoryView
					stack={stack}
					revisions={revisions.data ?? []}
					current={compose.data.text}
					timeZone={timeZone}
				/>
			)}
			<DeployedDialog
				stack={stack}
				open={showDeployed}
				onOpenChange={setShowDeployed}
			/>
			{deploying ? (
				<DeployDialog
					name={stack.name}
					open
					onOpenChange={(open) => {
						if (!open) {
							setDeploying(null);
							void queryClient.invalidateQueries({
								queryKey: revisionsKey(stack.name),
							});
						}
					}}
					title={dirty ? `Deploy changes to ${label}?` : `Redeploy ${label}`}
					cta={deploying.changes ? "Deploy changes" : "Redeploy"}
					intro={
						compose.data.deployedText === null
							? "This stack has not been deployed yet."
							: "neod runs docker compose up -d --remove-orphans with the secrets injected. Only the services below are touched."
					}
					plan={
						compose.data.deployedText !== null ? (
							<DeployPlan
								before={compose.data.deployedText}
								after={compose.data.text}
							/>
						) : undefined
					}
					message={undefined}
				/>
			) : null}
		</>
	);
}

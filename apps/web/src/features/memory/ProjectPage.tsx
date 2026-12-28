import type {
	MemoryDeleteSize,
	MemoryPageChoice,
	MemoryProjectComputer,
	MemoryProjectDetail,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { errorText, neoCode } from "@/lib/errors";
import { formatShortDate, formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BlockedWay } from "./ComputerLinks";
import {
	AgentFilesStay,
	ALSO_GOES,
	DeleteDialog,
	ForgetDialog,
	KeepDialog,
} from "./dialogs";
import { MemoryFrame } from "./MemoryFrame";
import {
	ANSWERS,
	computerIcon,
	deletedWords,
	folderOf,
	isNameOnly,
	memorySize,
	nameOf,
	plural,
	shownAnswer,
	summarize,
} from "./model";
import { OnlyFactsBanner, ProjectFacts } from "./ProjectFacts";
import { ProjectConnections } from "./ProjectLinks";
import { ProjectNumbers } from "./ProjectNumbers";
import {
	memoryKeys,
	useAgentFilesFrom,
	useComputers,
	useNames,
	useProject,
} from "./queries";
import { visible } from "./safe-text";
import { NO_FILTERS, setSearch } from "./search-store";
import { setTimeline } from "./timeline-store";
import { useDeleteSize } from "./use-facts-going";

type Choice = "yes" | "facts" | "no";

type Open =
	| { type: "keep" }
	| { type: "delete-pending"; devices: string[] }
	| { type: "delete-project" }
	| { type: "forget" };

const pendingOf = (project: MemoryProjectDetail) =>
	project.computers.filter((c) => c.keepPending);

const KEEPS_SENDING =
	"Computers that say Yes keep sending new conversations. Choose No first to stop that.";

export function ProjectPage({ id }: { id: string }) {
	const query = useProject(id);
	const computers = useComputers().data;
	const names = useNames();
	const queryClient = useQueryClient();
	const toast = useToast();
	const go = useGo();
	const [open, setOpen] = useState<Open>();
	const [busy, setBusy] = useState(false);
	// what a deletion takes of the facts, asked from neod
	const wholeSize = useDeleteSize({ by: "project", project: id }).data;
	const pendingSize = useDeleteSize(
		open?.type === "delete-pending"
			? { by: "project", project: id, devices: open.devices }
			: null,
	).data;
	const factsGoing = wholeSize?.facts;
	const project = query.data;
	/** A computer says No or Only facts, or all of them say No. */
	const narrowed =
		!!project &&
		(project.blocked ||
			project.computers.some((c) => c.answer === "no" || c.answer === "facts"));
	const agentFiles = useAgentFilesFrom(id, narrowed || open?.type === "keep");
	const back = { label: "Projects", href: "/memory/projects" };

	if (!project) {
		const gone = neoCode(query.error) === "NOT_FOUND";
		return (
			<MemoryFrame section="projects" title="Project" back={back}>
				{gone ? (
					<Empty
						icon="folder"
						title="No such project"
						text="It is not in neod."
						actions={
							<a className="btn" href="/memory/projects">
								All projects
							</a>
						}
					/>
				) : query.error ? (
					<Banner kind="error" title="The project cannot be read">
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)}
			</MemoryFrame>
		);
	}

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: memoryKeys.all });
	/** Runs a change, then reads the project again; a failure is said in a toast. */
	const change = async (run: () => Promise<void>) => {
		setBusy(true);
		try {
			await run();
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
			void refresh();
		}
	};
	const fresh = (of: string) =>
		queryClient.fetchQuery({
			queryKey: memoryKeys.project(of),
			queryFn: () => trpcClient.memory.projects.get.query({ project: of }),
			staleTime: 0,
		});
	const answerOf = (device: string) =>
		project.computers.find((c) => c.device === device)?.answer;

	const answer = (device: string, value: Choice) =>
		change(async () => {
			const before = answerOf(device);
			const name = nameOf(names, device);
			const { project: after } =
				await trpcClient.memory.projects.setAnswer.mutate({
					project: id,
					device,
					answer: value,
				});
			if (before === "yes" && value !== "yes")
				toast(`Sending stopped on ${name}`, { kind: "success" });
			else if (value === "yes")
				toast(`${name} sends ${project.name} from now on`, {
					kind: "success",
					sub: "Older sessions there: Claude Code asks you about them.",
				});
			else if (value === "facts")
				toast("Saved: only facts", {
					kind: "success",
					sub: "Nothing is sent yet.",
				});
			else toast(`${name}: No`, { kind: "success", sub: "Nothing is sent." });
			// the folder may have joined another project of the same repository
			if (after !== id) return go(`/memory/projects/${after}`);
			const next = await fresh(id);
			if (next.computers.some((c) => c.device === device && c.keepPending))
				setOpen({ type: "keep" });
		});

	const blockAll = () =>
		change(async () => {
			await trpcClient.memory.projects.block.mutate({
				project: id,
				blocked: true,
			});
			toast("Sending stopped on all computers", { kind: "success" });
			if (pendingOf(await fresh(id)).length > 0) setOpen({ type: "keep" });
		});

	const pending = pendingOf(project);
	const pendingDevices = pending.map((c) => c.device);
	const pendingNames = pendingDevices.map((d) => nameOf(names, d));
	const keep = () => {
		setOpen(undefined);
		return change(async () => {
			await trpcClient.memory.projects.keep.mutate({
				project: id,
				devices: pendingDevices,
			});
			toast("Kept", { kind: "success", sub: "You can delete it later." });
		});
	};

	const summary = summarize(project, names);
	const waiting = project.computers.filter(
		(c) => shownAnswer(c.answer) === "waiting",
	);
	const [asked] = waiting;
	const facts = project.computers.filter((c) => c.answer === "facts");
	const nameOnly = isNameOnly(project);
	const same = project.sameRepositoryAs;

	// every computer with access, and those that are known to this project
	const listed = (computers ?? []).filter((c) => c.removedAt === null);
	const devices = [
		...new Set([
			...listed.map((c) => c.id),
			...project.computers.map((c) => c.device),
		]),
	];
	const what = (part: MemoryProjectComputer | undefined) => {
		if (!part)
			return "Not asked yet. It asks when you first open the project there.";
		if (part.sessions)
			return `${plural(part.sessions, "session")} · ${memorySize(part.bytes)} stored`;
		return shownAnswer(part.answer) === "waiting"
			? "Asked, not answered"
			: "Nothing stored";
	};

	const quoted = (list: MemoryProjectComputer[]) =>
		list.map((c) => `${memorySize(c.bytes)} from ${nameOf(names, c.device)}`);

	const askDelete = (targets: MemoryProjectComputer[], alsoGoes: string) => ({
		sessions: targets.reduce((n, c) => n + c.sessions, 0),
		bytes: targets.reduce((n, c) => n + c.bytes, 0),
		note: targets.some((c) => c.answer === "yes")
			? `${alsoGoes} ${KEEPS_SENDING}`
			: alsoGoes,
	});
	const pageCounts = (size: MemoryDeleteSize | undefined) => ({
		paragraphs: size?.paragraphs,
		pages: size?.pages,
		mine: size?.mine,
		taken: size?.taken,
	});
	const remove =
		(devicesOnly?: string[]) => async (choice?: MemoryPageChoice) => {
			await trpcClient.memory.storage.delete.mutate({
				by: "project",
				project: id,
				...(devicesOnly ? { devices: devicesOnly } : {}),
				...choice,
			});
			void refresh();
		};
	const deleted = (size: { sessions: number; facts?: number }) => () => {
		setOpen(undefined);
		toast(deletedWords(size), { kind: "success" });
	};

	// A project that waits for its answer has nothing stored, so there is nothing to list, size up or delete.
	const hasStored = !(summary.main === "waiting" && project.sessions === 0);
	const sub = nameOnly ? undefined : (
		<>
			<span className="mono">{visible(folderOf(project) ?? "")}</span>
			{folderOf(project) ? " · " : null}
			{project.repository ? visible(project.repository) : "Not a repository"}
		</>
	);

	return (
		<MemoryFrame
			section="projects"
			title={visible(project.name)}
			badges={
				<>
					{" "}
					<Badge kind={ANSWERS[summary.main].badge}>
						{ANSWERS[summary.main].label}
					</Badge>
				</>
			}
			subtitle={sub}
			back={back}
		>
			<div className="stack-16">
				{asked ? (
					<Banner kind="warn" title="Waiting for your answer">
						Remember this project in neod? Until you answer, neod only knows the
						folder’s name. Work projects may have rules against storing them
						privately.
						{waiting.length > 1 ? (
							<> These buttons answer for {nameOf(names, asked.device)}.</>
						) : null}
						<span className="mm-banner-acts">
							{(["yes", "facts", "no"] as const).map((value) => (
								<Button
									key={value}
									size="sm"
									variant={value === "yes" ? "primary" : undefined}
									disabled={busy}
									onClick={() => void answer(asked.device, value)}
								>
									{ANSWERS[value].label}
								</Button>
							))}
						</span>
					</Banner>
				) : null}
				{pending.length > 0 ? (
					<Banner kind="warn" title="Keep or delete what is stored?">
						{pendingNames.join(" and ")} {pending.length === 1 ? "has" : "have"}{" "}
						stopped sending. neod still holds {quoted(pending).join(", ")}. It
						is kept until you answer.
						<span className="mm-banner-acts">
							<Button size="sm" disabled={busy} onClick={() => void keep()}>
								Keep
							</Button>
							<Button
								size="sm"
								variant="danger"
								onClick={() =>
									setOpen({ type: "delete-pending", devices: pendingDevices })
								}
							>
								Delete…
							</Button>
						</span>
					</Banner>
				) : null}
				{facts.length > 0 ? <OnlyFactsBanner project={project} /> : null}
				{same ? (
					<Banner
						title="Another project has the same repository"
						action={
							<a className="btn btn-sm" href={`/memory/projects/${same}`}>
								Open it
							</a>
						}
					>
						The two hold conversations of their own and are not merged.
					</Banner>
				) : null}

				<ProjectConnections project={id} />

				<section className="card">
					<div className="card-h">
						<h2 className="card-title">Answer per computer</h2>
					</div>
					<div className="card-b flush">
						<div className="list">
							{devices.map((device) => {
								const part = project.computers.find((c) => c.device === device);
								const computer = computers?.find((c) => c.id === device);
								const name = nameOf(names, device);
								const value =
									part && shownAnswer(part.answer) !== "waiting"
										? (part.answer as Choice)
										: "";
								return (
									<div className="lrow mm-answer" key={device}>
										<span className="tile">
											<Icon
												name={computerIcon(computer?.platform ?? "darwin")}
											/>
										</span>
										<div className="name-2">
											<b>
												<bdi>{name}</bdi>
											</b>
											<span className="mm-wrap">{what(part)}</span>
											{part?.heldBack?.answer === "blocked" ? (
												<span className="mm-wrap mm-held-note">
													Held back: a project of this computer is under No on
													all computers, so nothing of this answer is taken
													until that is lifted. <BlockedWay />
												</span>
											) : part?.heldBack ? (
												<span className="mm-wrap mm-held-note">
													Held back: the same computer said{" "}
													{part.heldBack.answer === "no" ? "No" : "Only facts"}{" "}
													over another connection, so nothing of this answer is
													taken.{" "}
													<a href="/memory/computers">Decide under Computers</a>
												</span>
											) : null}
										</div>
										{part ? (
											<span className="select mm-select">
												<select
													className="control"
													aria-label={`Answer for ${name}`}
													value={value}
													disabled={
														busy ||
														(computer !== undefined &&
															computer.removedAt !== null)
													}
													onChange={(event) =>
														void answer(device, event.target.value as Choice)
													}
												>
													{value ? null : (
														<option value="" disabled>
															No answer
														</option>
													)}
													{(["yes", "facts", "no"] as const).map((v) => (
														<option key={v} value={v}>
															{ANSWERS[v].label}
														</option>
													))}
												</select>
											</span>
										) : null}
									</div>
								);
							})}
						</div>
					</div>
					{narrowed && agentFiles > 0 ? (
						<div className="card-b">
							<AgentFilesStay count={agentFiles} />
						</div>
					) : null}
					<div className="card-f">
						<span className="t12 dim grow mm-foot-t">
							Each computer asks once per project. No on all computers stops
							every one of them.
						</span>
						<Button
							size="sm"
							disabled={busy || project.blocked}
							onClick={() => void blockAll()}
						>
							{project.blocked
								? "Every computer says No"
								: "No on all computers"}
						</Button>
					</div>
				</section>

				<ProjectFacts project={project} main={summary.main} />

				<ProjectNumbers project={id} />

				{hasStored ? (
					<>
						<section className="card">
							<div className="card-h">
								<h2 className="card-title">
									Sessions{" "}
									{project.sessions ? (
										<span className="dim">{project.sessions}</span>
									) : null}
								</h2>
							</div>
							<div className="card-b flush">
								{project.sessions === 0 ? (
									<p className="empty-line">
										<Icon name="message-square" size="sm" />
										{summary.main === "facts"
											? "No conversations are kept for this project."
											: "No sessions stored from this project."}
									</p>
								) : (
									<>
										<div className="list">
											{project.latest.map((session) => (
												<a
													className="lrow is-link mm-session"
													href={`/memory/c/${session.id}`}
													key={session.id}
													onClick={() => {
														setTimeline({ origin: "search" });
														setSearch({ q: "", filters: NO_FILTERS });
													}}
												>
													<div className="name-2">
														<b>
															<bdi>
																{visible(session.title) || "Untitled session"}
															</bdi>
														</b>
														<span>
															{nameOf(names, session.device)} ·{" "}
															{formatShortDate(session.startedAt)},{" "}
															{formatTime(session.startedAt)} ·{" "}
															{memorySize(session.bytes)}
														</span>
													</div>
													<div className="lrow-trail">
														<Icon name="chevron-right" size="sm" />
													</div>
												</a>
											))}
										</div>
										<p className="empty-line mm-more">
											Showing the newest {project.latest.length} of{" "}
											{project.sessions}.{" "}
											<button
												type="button"
												className="btn btn-link"
												onClick={() => {
													setSearch({
														q: "",
														filters: { ...NO_FILTERS, project: id },
														open: {},
													});
													go("/memory");
												}}
											>
												Search this project
											</button>{" "}
											to find older ones.
										</p>
									</>
								)}
							</div>
						</section>

						<section className="card">
							<div className="card-h">
								<h2 className="card-title">Delete</h2>
							</div>
							<div className="card-b">
								<div className="row g12 wrap-f">
									<p className="grow muted mm-flex-text">
										Deletes the conversations and facts of this project. The
										answers above stay.
									</p>
									<Button
										variant="danger"
										icon="trash"
										disabled={
											project.sessions === 0 &&
											!factsGoing &&
											!wholeSize?.notes &&
											!wholeSize?.summaries
										}
										onClick={() => setOpen({ type: "delete-project" })}
									>
										Delete project data…
									</Button>
								</div>
								<div className="row g12 wrap-f mm-forget">
									<p className="grow muted mm-flex-text">
										Forgets the project: its conversations, name, folder and
										every answer. The computers ask again.
									</p>
									<Button
										variant="danger"
										icon="trash"
										onClick={() => setOpen({ type: "forget" })}
									>
										Forget project…
									</Button>
								</div>
							</div>
						</section>
					</>
				) : null}
			</div>

			{open?.type === "keep" && pending.length > 0 ? (
				<KeepDialog
					name={visible(project.name)}
					computers={pendingNames}
					agentFiles={agentFiles}
					holds={pending
						.map(
							(c) =>
								`${plural(c.sessions, "session")} (${memorySize(c.bytes)}) from ${nameOf(names, c.device)}`,
						)
						.join(" and ")}
					onClose={() => setOpen(undefined)}
					onKeep={() => void keep()}
					onDelete={() =>
						setOpen({ type: "delete-pending", devices: pendingDevices })
					}
				/>
			) : null}
			{open?.type === "delete-pending"
				? (() => {
						const targets = project.computers.filter((c) =>
							open.devices.includes(c.device),
						);
						const size = askDelete(targets, ALSO_GOES.computers);
						return (
							<DeleteDialog
								title={`Delete ${visible(project.name)} data from ${targets.map((c) => nameOf(names, c.device)).join(", ")}?`}
								{...size}
								{...(pendingSize?.facts === undefined
									? {}
									: { facts: pendingSize.facts })}
								notes={pendingSize?.notes}
								summaries={pendingSize?.summaries}
								{...pageCounts(pendingSize)}
								run={remove(open.devices)}
								onClose={() => setOpen(undefined)}
								onDone={deleted({
									sessions: size.sessions,
									facts: pendingSize?.facts,
								})}
							/>
						);
					})()
				: null}
			{open?.type === "delete-project" ? (
				<DeleteDialog
					title={`Delete the data of ${visible(project.name)}?`}
					{...askDelete(project.computers, ALSO_GOES.project)}
					{...(wholeSize?.facts === undefined
						? {}
						: { facts: wholeSize.facts, whole: true })}
					notes={wholeSize?.notes}
					summaries={wholeSize?.summaries}
					{...pageCounts(wholeSize)}
					choose
					run={remove()}
					onClose={() => setOpen(undefined)}
					onDone={deleted({
						sessions: project.sessions,
						facts: wholeSize?.facts,
					})}
				/>
			) : null}
			{open?.type === "forget" ? (
				<ForgetDialog
					name={visible(project.name)}
					facts={factsGoing}
					{...pageCounts(wholeSize)}
					run={(choice) =>
						trpcClient.memory.projects.forget.mutate({ project: id, ...choice })
					}
					onClose={() => setOpen(undefined)}
					onDone={() => {
						toast(`Forgot ${project.name}`, { kind: "success" });
						queryClient.removeQueries({ queryKey: memoryKeys.project(id) });
						go("/memory/projects");
						void refresh();
					}}
				/>
			) : null}
		</MemoryFrame>
	);
}

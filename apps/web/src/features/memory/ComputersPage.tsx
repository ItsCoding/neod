import type { MemoryComputer, MemoryProjectSummary } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Checkbox } from "@/components/ui/fields";
import { StatusDot } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useAppHost } from "@/features/native/app-host";
import { ago } from "@/lib/ago";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatDate, formatShortDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { AddComputerDialog } from "./AddComputerDialog";
import { ComputerAgentRight } from "./AgentRights";
import { HeldLines, SameComputer } from "./ComputerLinks";
import { MemoryFrame } from "./MemoryFrame";
import { computerIcon, computerState, nameOf, plural } from "./model";
import { memoryKeys, useComputers, useNames, useProjects } from "./queries";
import { visible } from "./safe-text";
import { TickedLists } from "./TickedLists";

const SUBTITLE = "Each computer sends with its own access";

const waitingText = (computer: MemoryComputer) =>
	computer.waiting
		? `${plural(computer.waiting, "message")}${computer.lastSeenAt === null ? "" : `, as of ${formatShortDate(computer.lastSeenAt)}`}`
		: "Nothing";

/** Whether a computer takes part in a project: it sends its conversations, or only facts. */
const takesPart = (project: MemoryProjectSummary, computer: string) =>
	!project.blocked &&
	project.computers.some(
		(c) =>
			c.device === computer && (c.answer === "yes" || c.answer === "facts"),
	);

/**
 * A project it takes part in that others are in too. Of such a project neod shows it only what it sent itself, until the
 * owner gives the OK: anyone with a connected computer can claim a repository's address.
 */
const shares = (project: MemoryProjectSummary, computer: string) =>
	takesPart(project, computer) &&
	project.computers.some((c) => c.device !== computer);

/** The other computers of a shared project: those that send or sent something, else all of them. */
function othersOf(project: MemoryProjectSummary, computer: string) {
	const others = project.computers.filter((c) => c.device !== computer);
	const senders = others.filter(
		(c) => c.sessions > 0 || c.answer === "yes" || c.answer === "facts",
	);
	return (senders.length > 0 ? senders : others).map((c) => c.device);
}

type Open =
	| { type: "add" }
	| { type: "allow"; computer: MemoryComputer }
	| { type: "remove"; computer: MemoryComputer };

export function ComputersPage() {
	const query = useComputers();
	const projects = useProjects().data ?? [];
	const queryClient = useQueryClient();
	const toast = useToast();
	const phone = useAppHost()?.kind === "phone";
	const retryAfterConfirm = useRetryAfterConfirm();
	const [open, setOpen] = useState<Open>();
	const list = query.data?.filter((c) => c.removedAt === null);
	const projectName = (id: string) =>
		visible(projects.find((p) => p.id === id)?.name ?? "");

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: memoryKeys.all });

	const setGrants = async (computer: MemoryComputer, granted: string[]) => {
		await retryAfterConfirm(() =>
			trpcClient.memory.computers.setGrants.mutate({
				device: computer.id,
				projects: granted,
			}),
		);
		void refresh();
	};
	const unsee = async (
		computer: MemoryComputer,
		project: string,
		what = projectName(project),
	) => {
		try {
			await setGrants(
				computer,
				computer.granted.filter((id) => id !== project),
			);
			toast(`${computer.name} no longer sees ${what}`, {
				kind: "success",
			});
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		}
	};

	const add = () => setOpen({ type: "add" });
	const addButton = (
		<Button variant="primary" icon="plus" onClick={add}>
			Add a computer
		</Button>
	);
	const now = Date.now();

	let body: React.ReactNode;
	if (!list)
		body = query.error ? (
			<Banner kind="error" title="Memory cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (list.length === 0)
		body = (
			<div className="card">
				<Empty
					icon="monitor-smartphone"
					title="No computers yet"
					text="Add one to start. You get a single command to run on it."
					actions={addButton}
				/>
			</div>
		);
	else
		body = (
			<>
				<p className="muted mm-gap">
					A computer sees only what it sent itself, unless you allow more.
				</p>
				<div className="stack-16">
					{list.map((computer) => {
						const state = computerState(computer, now);
						const own = [
							...new Set([
								...computer.sends,
								...projects
									.filter((p) => takesPart(p, computer.id))
									.map((p) => p.id),
							]),
						];
						const shared = new Set(
							projects.filter((p) => shares(p, computer.id)).map((p) => p.id),
						);
						const added = computer.granted.filter((id) => !own.includes(id));
						const name = visible(computer.name);
						return (
							<section className="card" key={computer.id} aria-label={name}>
								<div className="card-h">
									<div className="row g12 min0">
										<span className="tile tile-lg">
											<Icon name={computerIcon(computer.platform)} />
										</span>
										<div className="min0">
											<h2 className="card-title">
												<bdi>{name}</bdi>
											</h2>
											<span className="status">
												<StatusDot kind={state.warn ? "warn" : "running"} />
												{state.text}
											</span>
										</div>
									</div>
								</div>
								<HeldLines computer={computer} projectName={projectName} />
								<dl className="kv">
									<dt>Last delivery</dt>
									<dd>
										{computer.sessions === 0 || computer.lastSeenAt === null
											? "Nothing yet"
											: ago(computer.lastSeenAt, now)}
									</dd>
									<dt>Waiting to send</dt>
									<dd>{waitingText(computer)}</dd>
									<dt>May see</dt>
									<dd>
										<div className="mm-chips">
											{own.map((id) => {
												const given = computer.granted.includes(id);
												const link = (
													<a
														className={
															shared.has(id) && given ? undefined : "chip"
														}
														href={`/memory/projects/${id}`}
														key={id}
													>
														{shared.has(id)
															? `${projectName(id)}, ${given ? "also from other computers" : "only what it sent"}`
															: projectName(id)}
													</a>
												);
												if (!shared.has(id) || !given) return link;
												return (
													<span className="chip" key={id}>
														{link}
														<button
															type="button"
															className="chip-x"
															aria-label={`Stop ${name} seeing what other computers sent to ${projectName(id)}`}
															onClick={() =>
																void unsee(
																	computer,
																	id,
																	`what other computers sent to ${projectName(id)}`,
																)
															}
														>
															<Icon name="x" size="xs" />
														</button>
													</span>
												);
											})}
											{added.map((id) => (
												<span className="chip" key={id}>
													{projectName(id)}
													<em>added by you</em>
													<button
														type="button"
														className="chip-x"
														aria-label={`Stop ${name} seeing ${projectName(id)}`}
														onClick={() => void unsee(computer, id)}
													>
														<Icon name="x" size="xs" />
													</button>
												</span>
											))}
											{own.length + added.length === 0 ? (
												<span className="muted">
													Only what it sends, and it sends nothing yet
												</span>
											) : null}
										</div>
									</dd>
									<ComputerAgentRight device={computer.id} />
									<dt>Added</dt>
									<dd>{formatDate(computer.createdAt)}</dd>
									<SameComputer computer={computer} projectName={projectName} />
								</dl>
								<div className="card-f mm-cfoot">
									<Button
										size="sm"
										onClick={() => setOpen({ type: "allow", computer })}
									>
										Allow more projects…
									</Button>
									<Button
										size="sm"
										variant="danger"
										onClick={() => setOpen({ type: "remove", computer })}
									>
										Remove access…
									</Button>
								</div>
							</section>
						);
					})}
				</div>
			</>
		);

	return (
		<MemoryFrame
			section="computers"
			title="Computers"
			subtitle={`${SUBTITLE}, and you can take it away.`}
			phoneSubtitle={`${SUBTITLE}.`}
			primary={addButton}
			phoneAction={
				phone
					? {
							id: "add",
							label: "Add a computer",
							icon: "plus",
							primary: true,
							onSelect: add,
						}
					: undefined
			}
		>
			<TickedLists />
			{body}
			{open?.type === "add" ? (
				<AddComputerDialog
					onClose={() => {
						setOpen(undefined);
						void refresh();
					}}
				/>
			) : null}
			{open?.type === "allow" ? (
				<AllowDialog
					computer={open.computer}
					onSave={(granted) => setGrants(open.computer, granted)}
					onClose={() => setOpen(undefined)}
				/>
			) : null}
			{open?.type === "remove" ? (
				<RemoveAccess
					computer={open.computer}
					onRemove={async () => {
						await trpcClient.memory.computers.remove.mutate({
							device: open.computer.id,
						});
						toast(`Access removed for ${open.computer.name}`, {
							kind: "success",
						});
						void refresh();
					}}
					onClose={() => setOpen(undefined)}
				/>
			) : null}
		</MemoryFrame>
	);
}

function AllowDialog({
	computer,
	onSave,
	onClose,
}: {
	computer: MemoryComputer;
	onSave: (projects: string[]) => Promise<void>;
	onClose: () => void;
}) {
	const projects = useProjects().data ?? [];
	const names = useNames();
	const toast = useToast();
	const [chosen, setChosen] = useState(() => new Set(computer.granted));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const shared = projects.filter((p) => shares(p, computer.id));
	const rest = projects.filter(
		(p) =>
			!computer.sends.includes(p.id) &&
			!takesPart(p, computer.id) &&
			p.sessions > 0,
	);
	const nothing = shared.length + rest.length === 0;
	const name = visible(computer.name);
	const who = (devices: string[]) =>
		devices.map((device) => nameOf(names, device)).join(", ");
	const box = (project: MemoryProjectSummary, desc: string) => (
		<Checkbox
			key={project.id}
			label={visible(project.name)}
			desc={desc}
			checked={chosen.has(project.id)}
			onChange={(event) => {
				const next = new Set(chosen);
				if (event.target.checked) next.add(project.id);
				else next.delete(project.id);
				setChosen(next);
			}}
		/>
	);
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onSave([...chosen]);
			toast("Saved", { kind: "success" });
			onClose();
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`What may ${name} see?`}
			subtitle="It always sees what it sent itself."
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={nothing}
						onClick={() => void save()}
					>
						Save
					</Button>
				</>
			}
		>
			{nothing ? (
				<p className="mm-p">
					There is no other project with stored conversations.
				</p>
			) : (
				<>
					<div className="stack-12 mm-cbs">
						{shared.map((project) =>
							box(
								project,
								`Also what ${who(othersOf(project, computer.id))} sent. Its sessions are told of it at their start.`,
							),
						)}
						{rest.map((project) =>
							box(
								project,
								`Sent by ${who(project.computers.filter((c) => c.sessions > 0).map((c) => c.device))}`,
							),
						)}
					</div>
					<p className="mm-p t12 dim mt16">
						Claude Code on {name} can then search and read these conversations.
					</p>
				</>
			)}
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}

function RemoveAccess({
	computer,
	onRemove,
	onClose,
}: {
	computer: MemoryComputer;
	onRemove: () => Promise<void>;
	onClose: () => void;
}) {
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Remove access for ${visible(computer.name)}?`}
			danger
			confirmLabel="Remove access"
			onConfirm={onRemove}
			message={
				<>
					<span className="mm-line">
						It can no longer send or search.
						{computer.waiting
							? ` The ${plural(computer.waiting, "message")} still waiting on it will not arrive.`
							: ""}
					</span>
					<span className="mm-line">
						What it already sent stays in neod. You can delete it under Storage
						and settings.
					</span>
				</>
			}
		/>
	);
}

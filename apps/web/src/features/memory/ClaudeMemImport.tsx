import type {
	MemoryAnswer,
	MemoryClaudeMem,
	MemoryProjectSummary,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox, Select } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { factsGoToo, ImportedFacts } from "./ImportedFacts";
import { computerIcon, nameOf, plural } from "./model";
import {
	memoryKeys,
	useClaudeMem,
	useComputers,
	useImportedDraw,
	useNames,
	useProjects,
} from "./queries";
import { visible } from "./safe-text";
import { useFocusBack } from "./use-focus-back";

// Taking over claude-mem's notes: per computer what is there, how far it is, what came in, and removing it all. The computer
// sends; neod counts. Project names of claude-mem are shown only once the owner asked for them.

type Computer = MemoryClaudeMem["computers"][number];
const count = new Intl.NumberFormat("en-US");
const notesText = (n: number) =>
	`${count.format(n)} ${n === 1 ? "note" : "notes"}`;

const finished = (computer: Computer) =>
	computer.progress !== null &&
	computer.progress.total > 0 &&
	computer.progress.done >= computer.progress.total;

const Row = ({
	icon,
	title,
	children,
	actions,
}: {
	icon?: ReactNode;
	title: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
}) => (
	<div className="mm-imp-row">
		{icon}
		<div className="mm-imp-main">
			<b>{title}</b>
			{children}
		</div>
		{actions ? <div className="mm-imp-acts">{actions}</div> : null}
	</div>
);

function ComputerRow({
	computer,
	name,
	platform,
	primary,
	onImport,
}: {
	computer: Computer;
	name: string;
	platform: Parameters<typeof computerIcon>[0];
	primary: boolean;
	onImport: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const stop = async () => {
		try {
			await trpcClient.memory.imports.claudeMem.stop.mutate({
				device: computer.device,
			});
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		}
		await queryClient.invalidateQueries({ queryKey: memoryKeys.claudeMem });
	};
	const icon = <Icon name={computerIcon(platform)} />;
	const stopButton = (
		<Button size="sm" onClick={() => void stop()}>
			Stop
		</Button>
	);
	const { progress } = computer;
	if (computer.found?.stopped)
		return (
			<Row icon={icon} title={name}>
				<span>
					claude-mem there answers in a shape neod cannot read, so nothing is
					imported from it.
				</span>
			</Row>
		);
	if (computer.on && finished(computer))
		return (
			<Row
				icon={icon}
				title={name}
				actions={
					<>
						{stopButton}
						<Button size="sm" onClick={onImport}>
							Import again…
						</Button>
					</>
				}
			>
				<span>
					All of {name}’s notes were looked at. New ones still come in while
					Claude Code runs there.
				</span>
			</Row>
		);
	if (computer.on)
		return (
			<Row icon={icon} title={name} actions={stopButton}>
				{progress && progress.total > 0 ? (
					<>
						<b className="num">
							{count.format(progress.done)} of {notesText(progress.total)}
						</b>
						<Progress
							label="Notes sent"
							value={(progress.done / progress.total) * 100}
						/>
					</>
				) : null}
				<span>
					{name} sends them while Claude Code runs there. You can close this
					page.
				</span>
			</Row>
		);
	const total = computer.found?.total ?? 0;
	return (
		<Row
			icon={icon}
			title={name}
			actions={
				<Button
					size="sm"
					variant={primary ? "primary" : undefined}
					onClick={onImport}
				>
					Import…
				</Button>
			}
		>
			<span>
				{total > 0 ? `About ${notesText(total)}` : "No notes counted"}
			</span>
		</Row>
	);
}

/** What came in, what did not and why, and the button that takes it all back. */
function Outcome({ status }: { status: MemoryClaudeMem }) {
	const [asked, setAsked] = useState(false);
	useFocusBack(asked);
	const notes = status.imported.reduce((n, p) => n + p.notes, 0);
	const summaries = status.imported.reduce((n, p) => n + p.summaries, 0);
	const sum = (part: keyof NonNullable<Computer["progress"]>) =>
		status.computers.reduce((n, c) => n + Number(c.progress?.[part] ?? 0), 0);
	const left: [number, string][] = [
		[sum("leftKind"), "about how you work"],
		[sum("leftEmpty"), "with nothing in them"],
		[sum("leftOlder"), "older than your Yes takes"],
		[sum("leftOutside"), "naming a file outside the project"],
		[sum("leftUnsafe"), "reading like a permission"],
		[sum("old"), "older than neod keeps"],
		[sum("deleted"), "that you deleted"],
		[sum("refused"), "that neod does not take"],
	];
	const out = left.filter(([n]) => n > 0);
	const known = sum("known");
	const held = notes + summaries;
	if (held + known + out.length === 0) return null;
	const both =
		summaries === 0
			? notesText(notes)
			: `${notesText(notes)} and ${plural(summaries, "session summary", "session summaries")}`;
	return (
		<>
			<dl className="mm-imp-kv">
				<dt>Imported</dt>
				<dd>{both}</dd>
				{known > 0 ? (
					<>
						<dt>Were here already</dt>
						<dd>{count.format(known)}</dd>
					</>
				) : null}
				{out.length > 0 ? (
					<>
						<dt>Left out</dt>
						<dd>
							{out.map(([n, why]) => `${count.format(n)} ${why}`).join(", ")}
						</dd>
					</>
				) : null}
			</dl>
			{held > 0 ? <ImportedFacts held={held} /> : null}
			{held > 0 ? (
				<Row
					title="Remove everything imported from claude-mem"
					actions={
						<Button size="sm" variant="danger" onClick={() => setAsked(true)}>
							Remove…
						</Button>
					}
				>
					<span>claude-mem on your computers keeps its own copy.</span>
				</Row>
			) : null}
			{asked ? (
				<Remove both={both} held={held} onClose={() => setAsked(false)} />
			) : null}
		</>
	);
}

function Remove({
	both,
	held,
	onClose,
}: {
	both: string;
	held: number;
	onClose: () => void;
}) {
	const facts = useImportedDraw(held).data?.facts ?? 0;
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const remove = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.memory.imports.claudeMem.remove.mutate({}),
			);
			toast("Removed", { kind: "success" });
			await queryClient.invalidateQueries({ queryKey: memoryKeys.all });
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
			title="Remove everything imported from claude-mem?"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						loading={busy}
						onClick={() => void remove()}
					>
						Remove
					</Button>
				</>
			}
		>
			<p className="mm-p">
				{both} go, on this server and from the search.{factsGoToo(facts)} A
				later import does not bring them back. Importing is switched off on
				every computer.
			</p>
			<p className="mm-p">
				Backups keep them until they expire. claude-mem on your computers keeps
				its own copy.
			</p>
			{error ? (
				<Banner kind="error" title="Not removed">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}

/** Why a project of this computer brings nothing; "" where it does. */
function refusal(answers: (MemoryAnswer | null)[]): string {
	if (answers.includes("no")) return "you answered No to it";
	if (answers.includes("facts"))
		return "you answered Only facts, so no notes come in";
	return answers.includes("yes")
		? ""
		: "open Claude Code in its folder first and answer Yes";
}

const OWN = "own";

function ImportDialog({
	computer,
	name,
	projects,
	held,
	onClose,
}: {
	computer: Computer;
	name: string;
	projects: readonly MemoryProjectSummary[];
	/** Projects this computer is held back in: neod takes nothing of them. */
	held: ReadonlyMap<string, string>;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [unticked, setUnticked] = useState<ReadonlySet<string>>(
		() =>
			new Set(
				computer.folders
					.filter((f) => computer.skip.includes(f.localId))
					.map((f) => f.project),
			),
	);
	const [picked, setPicked] = useState<Record<string, string>>(() =>
		Object.fromEntries(computer.names.map((n) => [n.name, n.project])),
	);

	const mine = [...new Set(computer.folders.map((f) => f.project))].flatMap(
		(id) => {
			const project = projects.find((p) => p.id === id);
			if (!project) return [];
			const folders = computer.folders.filter((f) => f.project === id);
			const notes = folders.flatMap(
				(f) =>
					computer.found?.folders.find((c) => c.localId === f.localId)?.notes ??
					[],
			);
			return [
				{
					project,
					folders,
					why: project.blocked
						? "you answered No to it"
						: held.has(id)
							? held.get(id) === "blocked"
								? "held back: a project of this computer is under No on all computers"
								: "held back, decide under Computers first"
							: refusal(folders.map((f) => f.answer)),
					notes:
						notes.length > 0 ? notes.reduce((a, b) => a + b, 0) : undefined,
				},
			];
		},
	);
	/** Where a name may go: an open project this computer has not answered otherwise than Yes. */
	const targets = projects.filter(
		(p) =>
			!p.blocked &&
			!held.has(p.id) &&
			computer.folders.every((f) => f.project !== p.id || f.answer === "yes"),
	);
	const names = computer.found?.names;
	const chosen = mine.filter((m) => !m.why && !unticked.has(m.project.id));
	const named = (names ?? []).flatMap(({ name: from }) => {
		const to = picked[from];
		return to ? [{ name: from, project: to === OWN ? null : to }] : [];
	});

	const run = async (action: () => Promise<unknown>) => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(action);
			await queryClient.invalidateQueries({ queryKey: memoryKeys.all });
			return true;
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			return false;
		} finally {
			setBusy(false);
		}
	};
	const start = async () => {
		const done = await run(() =>
			trpcClient.memory.imports.claudeMem.start.mutate({
				device: computer.device,
				names: named,
				skip: mine
					.filter((m) => !m.why && unticked.has(m.project.id))
					.flatMap((m) => m.folders.map((f) => f.localId)),
			}),
		);
		if (done) {
			toast("Import switched on", { kind: "success" });
			onClose();
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Import from claude-mem on ${name}`}
			subtitle="Choose the projects."
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={chosen.length + named.length === 0}
						onClick={() => void start()}
					>
						Import
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<div className="mm-imp-box">
					{mine.map((m) => (
						<Checkbox
							key={m.project.id}
							label={visible(m.project.name)}
							desc={[
								m.notes === undefined ? "" : notesText(m.notes),
								m.why || "you said Yes to this project",
							]
								.filter(Boolean)
								.join(" · ")}
							checked={!m.why && !unticked.has(m.project.id)}
							disabled={!!m.why || busy}
							onChange={(event) => {
								const next = new Set(unticked);
								if (event.target.checked) next.delete(m.project.id);
								else next.add(m.project.id);
								setUnticked(next);
							}}
						/>
					))}
					{mine.length === 0 ? (
						<p className="mm-p">
							{name} has no folder neod knows. Open Claude Code in a project
							there and answer Yes.
						</p>
					) : null}
				</div>

				{names ? (
					names.length > 0 ? (
						<div className="mm-imp-box">
							{names.map((from) => (
								<div className="mm-imp-name" key={from.name}>
									<span>
										<bdi>{visible(from.name)}</bdi>
										<span className="d">
											{notesText(from.notes)} · Claude Code no longer has the
											conversations these came from
										</span>
									</span>
									<Select
										aria-label={`Project in neod for ${visible(from.name)}`}
										value={picked[from.name] ?? ""}
										disabled={busy}
										onChange={(event) =>
											setPicked({
												...picked,
												[from.name]: event.target.value,
											})
										}
										options={[
											{ value: "", label: "Leave out" },
											...targets.map((p) => ({
												value: p.id,
												label: `Put into ${visible(p.name)}`,
											})),
											{ value: OWN, label: "Keep as a project of its own" },
										]}
									/>
								</div>
							))}
						</div>
					) : (
						<p className="mm-p">
							There are no projects without a folder on {name}.
						</p>
					)
				) : computer.showNames ? (
					<p className="mm-p">
						Waiting for {name} to tell the names of its projects without a
						folder. It does while Claude Code runs there.
					</p>
				) : (
					<div className="mm-imp-row mm-imp-ask">
						<div className="mm-imp-main">
							<span>
								claude-mem may hold notes of projects that Claude Code no longer
								has the conversations of. Their names are told only when you
								ask.
							</span>
						</div>
						<Button
							size="sm"
							disabled={busy}
							onClick={() =>
								void run(() =>
									trpcClient.memory.imports.claudeMem.showNames.mutate({
										device: computer.device,
									}),
								)
							}
						>
							Show names
						</Button>
					</div>
				)}

				<p className="mm-p">
					{name} removes passwords and keys before it sends anything. claude-mem
					itself is not changed. Where you answered “No, only from now on”,
					older notes of that folder stay on {name}. It runs while Claude Code
					runs there.
				</p>
				{error ? (
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

export function ClaudeMemCard() {
	const query = useClaudeMem();
	const computers = useComputers().data;
	const projects = useProjects().data ?? [];
	const names = useNames();
	const [asked, setAsked] = useState<string>();
	useFocusBack(asked !== undefined);
	const status = query.data;

	const listed =
		status?.computers.filter((c) => c.found !== null || c.on) ?? [];
	const open = status?.computers.find((c) => c.device === asked);
	const nameFor = (device: string) => visible(nameOf(names, device));
	return (
		<section className="card" aria-label="claude-mem">
			<div className="card-h">
				<div className="min0">
					<h2 className="card-title">claude-mem</h2>
					{listed.length > 0 ? (
						<p className="t12 dim">
							neod’s plugin found it on these computers.
						</p>
					) : null}
				</div>
			</div>
			<div className="card-b flush">
				{!status ? (
					query.error ? (
						<Banner
							kind="error"
							title="claude-mem’s import cannot be read"
							action={
								<Button size="sm" onClick={() => void query.refetch()}>
									Try again
								</Button>
							}
						>
							{errorText(query.error)}
						</Banner>
					) : (
						<Skeleton kind="rows" />
					)
				) : (
					<>
						{listed.length === 0 ? (
							<p className="mm-p mm-imp-empty">
								neod’s plugin has not found claude-mem on a computer. It looks
								while Claude Code runs there.
							</p>
						) : null}
						{listed.map((computer, index) => (
							<ComputerRow
								key={computer.device}
								computer={computer}
								name={nameFor(computer.device)}
								platform={
									computers?.find((c) => c.id === computer.device)?.platform ??
									"linux"
								}
								primary={index === 0}
								onImport={() => setAsked(computer.device)}
							/>
						))}
						<Outcome status={status} />
					</>
				)}
			</div>
			{open ? (
				<ImportDialog
					computer={open}
					name={nameFor(open.device)}
					projects={projects}
					held={
						new Map(
							computers
								?.find((c) => c.id === open.device)
								?.heldBack?.map((h) => [h.project, h.answer] as const),
						)
					}
					onClose={() => setAsked(undefined)}
				/>
			) : null}
		</section>
	);
}

/** Whether something was imported and nothing is still on the way. */
export const importedAll = (status: MemoryClaudeMem | undefined) =>
	!!status &&
	status.imported.some((p) => p.notes + p.summaries > 0) &&
	status.computers.every((c) => !c.on || finished(c));

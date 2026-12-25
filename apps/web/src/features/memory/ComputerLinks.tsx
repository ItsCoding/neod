import type {
	MemoryComputer,
	MemoryComputerChange,
	MemoryComputerEffect,
	MemoryComputerLinks,
	MemoryHeldBack,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { UNKNOWN_COMPUTER } from "./model";
import { memoryKeys, useLinks, useProjects } from "./queries";
import { visible } from "./safe-text";
import { useFocusBack } from "./use-focus-back";

// "The same computer as …" with its undo, and "count the answer of now". Each says before the click what it changes: which
// computers, which projects, and what Claude Code is given again.

type Connection = MemoryComputerLinks["computers"][number];
type ProjectName = (id: string) => string;
type Held = NonNullable<MemoryComputer["heldBack"]>[number];

const usePreview = (change: MemoryComputerChange | undefined) =>
	useQuery({
		queryKey: memoryKeys.preview(change),
		queryFn: () =>
			trpcClient.memory.computers.preview.query(change as MemoryComputerChange),
		enabled: change !== undefined,
		// what a change would do is asked when it is asked about, never taken from before
		gcTime: 0,
		retry: false,
	});

/** "laptop", told from another of the same name by when it was added and whether it was removed. */
function words(id: string, all: readonly Connection[]): string {
	const one = all.find((c) => c.id === id);
	if (!one) return UNKNOWN_COMPUTER;
	const twin = all.some((c) => c.id !== id && c.name === one.name);
	const extra = [
		twin ? `added ${formatDate(one.createdAt)}` : "",
		one.removedAt === null ? "" : "removed",
	].filter(Boolean);
	return `${visible(one.name)}${extra.length > 0 ? ` (${extra.join(", ")})` : ""}`;
}

/** What is held back, or used again, as the change would do it. */
function Effects({
	effects,
	all,
	projectName,
	none,
}: {
	effects: readonly MemoryComputerEffect[];
	all: readonly Connection[];
	projectName: ProjectName;
	none: string;
}) {
	if (effects.length === 0) return <p>{none}</p>;
	const after = {
		all: "used again: Claude Code can search and read it and is told it, and neod takes what is new",
		facts: "only its facts are used, and no new conversation is taken",
		nothing:
			"not searched, read or told to Claude Code, and nothing new is taken",
	};
	return (
		<ul className="mm-effects">
			{effects.map((effect) => (
				<li key={`${effect.project} ${effect.device}`}>
					What <bdi>{words(effect.device, all)}</bdi> sent and sends to{" "}
					<bdi>{projectName(effect.project)}</bdi>: {after[effect.to]}.
				</li>
			))}
		</ul>
	);
}

/** A change shown before it is made; the button waits until neod has said what it does. */
function Change({
	change,
	title,
	label,
	confirm,
	onClose,
	children,
	none,
	all,
	projectName,
	ready = true,
}: {
	change: MemoryComputerChange | undefined;
	title: string;
	label: string;
	confirm: () => Promise<unknown>;
	onClose: () => void;
	children: ReactNode;
	none: string;
	all: readonly Connection[];
	projectName: ProjectName;
	ready?: boolean;
}) {
	const preview = usePreview(change);
	const queryClient = useQueryClient();
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await confirm();
			toast("Saved", { kind: "success" });
			await queryClient.invalidateQueries({ queryKey: memoryKeys.all });
			onClose();
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			setBusy(false);
		}
	};
	const wrong = error ?? (preview.error ? errorText(preview.error) : undefined);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={title}
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={!ready || !preview.data}
						onClick={() => void save()}
					>
						{label}
					</Button>
				</>
			}
		>
			<div className="mm-p stack-12">
				{children}
				{preview.data ? (
					<Effects
						effects={preview.data}
						all={all}
						projectName={projectName}
						none={none}
					/>
				) : null}
				{wrong ? (
					<Banner kind="error" title="Not possible">
						{wrong}
						{wrong.endsWith("after that answer")
							? ". Give the answer of this computer again, on it or under Projects, then count it."
							: ""}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/**
 * Where "No on all computers" is lifted: on the project under it, when only one is; else in the list. neod does not say
 * which project holds a computer back.
 */
export function BlockedWay() {
	const blocked = (useProjects().data ?? []).filter((p) => p.blocked);
	const [one] = blocked;
	return blocked.length === 1 && one ? (
		<a href={`/memory/projects/${one.id}`}>
			Open <bdi>{visible(one.name)}</bdi>
		</a>
	) : (
		<a href="/memory/projects">Open Projects</a>
	);
}

/** One plain line for what is held back, with the button beside it. A removed computer gets none. */
export function HeldLines({
	computer,
	projectName,
}: {
	computer: MemoryComputer;
	projectName: ProjectName;
}) {
	const links = useLinks().data;
	const projects = useProjects().data ?? [];
	const [asked, setAsked] = useState<Held>();
	useFocusBack(asked !== undefined);
	const retryAfterConfirm = useRetryAfterConfirm();
	const held = computer.removedAt === null ? (computer.heldBack ?? []) : [];
	if (held.length === 0) return null;
	const name = visible(computer.name);
	const said = (answer: MemoryHeldBack["answer"]) =>
		answer === "no" ? "No" : "Only facts";
	/** The day of the older answer; nothing when neod does not say it. */
	const dated = (at: number | undefined, before: string) =>
		at === undefined ? null : `${before}${formatDate(at)}`;
	/** What this connection itself says of a project. */
	const own = (project: string) =>
		projects
			.find((p) => p.id === project)
			?.computers.find((c) => c.device === computer.id)?.answer === "facts"
			? "Only facts"
			: "Yes";
	return (
		<div className="mm-held">
			{held.map((one) =>
				// no button: nothing counts while a project of this computer is under No everywhere
				one.answer === "blocked" ? (
					<div className="mm-held-line" key={one.project}>
						<Icon name="alert-triangle" size="sm" />
						<span>
							A project of this computer is under No on all computers, so
							nothing of its {own(one.project)} to{" "}
							<bdi>{projectName(one.project)}</bdi> is taken until that is
							lifted.
						</span>
						<BlockedWay />
					</div>
				) : (
					<div className="mm-held-line" key={one.project}>
						<Icon name="alert-triangle" size="sm" />
						<span>
							The same computer said {said(one.answer)} to{" "}
							<bdi>{projectName(one.project)}</bdi> over another connection
							{dated(one.at, " on ")}, so nothing of its {own(one.project)} is
							taken.
						</span>
						<Button size="sm" onClick={() => setAsked(one)}>
							Count the answer of now
						</Button>
					</div>
				),
			)}
			{asked ? (
				<Change
					change={{
						type: "countNow",
						device: computer.id,
						project: asked.project,
					}}
					title="Count the answer of now?"
					label="Count the answer of now"
					confirm={() =>
						retryAfterConfirm(() =>
							trpcClient.memory.computers.countNow.mutate({
								device: computer.id,
								project: asked.project,
							}),
						)
					}
					onClose={() => setAsked(undefined)}
					all={links?.computers ?? []}
					projectName={projectName}
					none="Nothing that is stored changes."
				>
					<p>
						{name} says {own(asked.project)} to{" "}
						<bdi>{projectName(asked.project)}</bdi>. That answer then counts for
						what its other connections sent there too, in place of the{" "}
						{said(asked.answer)}
						{dated(asked.at, " of ")}, until this computer says{" "}
						{asked.answer === "facts" ? "“Only facts” or " : ""}No again.
					</p>
					<p>
						{name} goes on by itself at its next contact or within a quarter of
						an hour. It sends from the moment of its answer on: what was written
						between the {said(asked.answer)} and that stays on it.
					</p>
				</Change>
			) : null}
		</div>
	);
}

/** The computers the owner named the same as this one, each with its undo, and the button that names one. */
export function SameComputer({
	computer,
	projectName,
}: {
	computer: MemoryComputer;
	projectName: ProjectName;
}) {
	const links = useLinks().data;
	const [undo, setUndo] = useState<string>();
	const [naming, setNaming] = useState(false);
	useFocusBack(undo !== undefined);
	useFocusBack(naming);
	const retryAfterConfirm = useRetryAfterConfirm();
	if (!links) return null;
	const all = links.computers;
	const linked = [
		...new Set(
			links.same.flatMap((link) =>
				link.device === computer.id
					? [link.as]
					: link.as === computer.id
						? [link.device]
						: [],
			),
		),
	];
	const others = all.filter(
		(c) => c.id !== computer.id && !linked.includes(c.id),
	);
	const name = visible(computer.name);
	if (linked.length === 0 && others.length === 0) return null;
	// a row of the card's `dl`
	return (
		<>
			<dt>The same computer as</dt>
			<dd className="mm-same">
				{linked.map((other) => (
					<div className="mm-same-line" key={other}>
						<bdi>{words(other, all)}</bdi>
						<Button size="sm" onClick={() => setUndo(other)}>
							Not the same
						</Button>
					</div>
				))}
				{others.length > 0 ? (
					<Button size="sm" variant="ghost" onClick={() => setNaming(true)}>
						Same computer as…
					</Button>
				) : null}
			</dd>
			{naming ? (
				<Name
					computer={computer}
					others={others}
					all={all}
					projectName={projectName}
					onClose={() => setNaming(false)}
				/>
			) : null}
			{undo ? (
				<Change
					change={{ type: "notSame", device: computer.id, as: undo }}
					title="Not the same computer?"
					label="Not the same"
					confirm={() =>
						retryAfterConfirm(() =>
							trpcClient.memory.computers.notSame.mutate({
								device: computer.id,
								as: undo,
							}),
						)
					}
					onClose={() => setUndo(undefined)}
					all={all}
					projectName={projectName}
					none="Nothing that is held back changes."
				>
					<p>
						neod then no longer counts {name} and <bdi>{words(undo, all)}</bdi>{" "}
						as one computer. What you counted through this link ends with it.
					</p>
				</Change>
			) : null}
		</>
	);
}

function Name({
	computer,
	others,
	all,
	projectName,
	onClose,
}: {
	computer: MemoryComputer;
	others: readonly Connection[];
	all: readonly Connection[];
	projectName: ProjectName;
	onClose: () => void;
}) {
	const [as, setAs] = useState("");
	const name = visible(computer.name);
	return (
		<Change
			change={as ? { type: "same", device: computer.id, as } : undefined}
			ready={as !== ""}
			title={`Which computer is ${name}?`}
			label="They are the same"
			confirm={() =>
				trpcClient.memory.computers.same.mutate({ device: computer.id, as })
			}
			onClose={onClose}
			all={all}
			projectName={projectName}
			none="Nothing that is stored is held back by this now."
		>
			<p>
				For a computer that was connected again as a new one. neod then takes
				the two as one when it holds something back: the strictest answer either
				gave for a project, No or Only facts, holds for what either of them sent
				and for what arrives from then on. No access moves from one to the
				other, and neither starts to send.
			</p>
			<Field label="The same computer as" htmlFor="mm-same-as">
				<Select
					id="mm-same-as"
					value={as}
					onChange={(event) => setAs(event.target.value)}
					options={[
						{ value: "", label: "Choose" },
						...others.map((c) => ({ value: c.id, label: words(c.id, all) })),
					]}
				/>
			</Field>
		</Change>
	);
}

import type {
	MemoryComputer,
	MemoryComputerChange,
	MemoryComputerEffect,
	MemoryComputerLinks,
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
import { type HeldBack, heldBackOf } from "./held";
import { UNKNOWN_COMPUTER } from "./model";
import { memoryKeys, useLinks } from "./queries";
import { visible } from "./safe-text";

// "The same computer as …" with its undo, and "count the answer of now". Each says before the click what it changes: which
// computers, which projects, and what Claude Code is given again.

type Connection = MemoryComputerLinks["computers"][number];
type ProjectName = (id: string) => string;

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
		all: "used again: Claude Code can search and read it, and is told it",
		facts: "only its facts are used",
		nothing: "not searched, read or told to Claude Code",
	};
	return (
		<ul className="mm-effects">
			{effects.map((effect) => (
				<li key={`${effect.project} ${effect.device}`}>
					What <bdi>{words(effect.device, all)}</bdi> sent to{" "}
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
					</Banner>
				) : null}
			</div>
		</Dialog>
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
	const [asked, setAsked] = useState<HeldBack>();
	const retryAfterConfirm = useRetryAfterConfirm();
	const held = computer.removedAt === null ? heldBackOf(computer) : [];
	if (held.length === 0) return null;
	const name = visible(computer.name);
	const said = (answer: HeldBack["answer"]) =>
		answer === "no" ? "No" : "Only facts";
	return (
		<div className="mm-held">
			{held.map((one) => (
				<div className="mm-held-line" key={one.project}>
					<Icon name="alert-triangle" size="sm" />
					<span>
						An older connection said {said(one.answer)} to{" "}
						<bdi>{projectName(one.project)}</bdi> on {formatDate(one.at)}, so
						neod gives nothing of it yet.
					</span>
					<Button size="sm" onClick={() => setAsked(one)}>
						Count the answer of now
					</Button>
				</div>
			))}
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
						{name} says Yes to <bdi>{projectName(asked.project)}</bdi> now. The{" "}
						{said(asked.answer)} of {formatDate(asked.at)} then no longer holds
						back what was sent to it, until this computer says No again.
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
	return (
		<div className="mm-same">
			{linked.map((other) => (
				<div className="mm-same-line" key={other}>
					<span>
						The same computer as <bdi>{words(other, all)}</bdi>
					</span>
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
		</div>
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
				gave for a project, No or Only facts, holds for what the other sent
				there too. No access moves from one to the other, and neither starts to
				send.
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

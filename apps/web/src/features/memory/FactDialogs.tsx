import { MemoryFactKind, memoryLine } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select, Textarea } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { SaidWords } from "./FactLinks";
import type { FactRow } from "./facts-api";
import { KINDS, looksSecret, SECRET_REFUSED } from "./facts-model";
import { shownAnswer } from "./model";
import { useFacts, useProjects } from "./queries";
import { visible } from "./safe-text";

// Writing, correcting, replacing and deleting a fact. A text that looks like a key or password is refused here, before it
// leaves the browser; neod checks again.

/** What neod takes from the owner in these fields; a longer note of the Assistant stays editable. */
const TEXT_MAX = 500;

/** One dialog action: it shows what went wrong where it was asked and closes when it is done. */
function useSubmit(onDone: () => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const retryAfterConfirm = useRetryAfterConfirm();
	const go = async (action: () => Promise<unknown>) => {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(action);
			onDone();
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			setBusy(false);
		}
	};
	return { busy, error, setError, go };
}

/** The text as neod takes it, or the reason why not. */
function checked(text: string): { line: string } | { problem: string } {
	const line = memoryLine(text);
	if (line === "") return { problem: "Write something first." };
	if (looksSecret(line)) return { problem: SECRET_REFUSED };
	return { line };
}

const Problem = ({ error }: { error: string | undefined }) =>
	error ? (
		<p className="err mt4" role="alert">
			{error}
		</p>
	) : null;

export function AddFactDialog({
	project,
	onClose,
}: {
	project?: string;
	onClose: () => void;
}) {
	const projects = useProjects().data ?? [];
	const toast = useToast();
	const [of, setOf] = useState(project ?? "");
	const [kind, setKind] = useState<MemoryFactKind>("decision");
	const [text, setText] = useState("");
	const { busy, error, setError, go } = useSubmit(() => {
		toast("neod remembers this", {
			kind: "success",
			...(of ? { sub: "Claude is told it at the next start there." } : {}),
		});
		onClose();
	});
	const save = () => {
		const result = checked(text);
		if ("problem" in result) {
			if (result.problem === SECRET_REFUSED) setText("");
			return setError(result.problem);
		}
		void go(() =>
			trpcClient.memory.facts.add.mutate({
				project: of || null,
				kind,
				text: result.line,
			}),
		);
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Add a fact"
			icon="diamond"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button variant="primary" loading={busy} onClick={save}>
						Remember
					</Button>
				</>
			}
		>
			<div className="field">
				<label className="label" htmlFor="mf-project">
					Project
				</label>
				<Select
					id="mf-project"
					value={of}
					onChange={(event) => setOf(event.target.value)}
					options={[
						{ value: "", label: "No project: about everything" },
						...projects
							.filter(
								(p) =>
									!p.computers.every((c) => shownAnswer(c.answer) === "no"),
							)
							.map((p) => ({ value: p.id, label: visible(p.name) })),
					]}
				/>
			</div>
			{of ? null : (
				<p className="t12 dim mt4">
					Claude Code is not told facts without a project.
				</p>
			)}
			<div className="field mt12">
				<label className="label" htmlFor="mf-kind">
					Kind
				</label>
				<Select
					id="mf-kind"
					value={kind}
					onChange={(event) =>
						setKind(MemoryFactKind.parse(event.target.value))
					}
					options={Object.entries(KINDS).map(([value, label]) => ({
						value,
						label,
					}))}
				/>
			</div>
			<div className="field mt12">
				<label className="label" htmlFor="mf-text">
					What should neod remember?
				</label>
				<Textarea
					id="mf-text"
					className="mf-area"
					rows={3}
					maxLength={TEXT_MAX}
					placeholder="One short sentence"
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
			</div>
			{error ? (
				<Problem error={error} />
			) : (
				<p className="t12 dim mt4">
					Up to {TEXT_MAX} characters. It counts as “You said”.
				</p>
			)}
		</Dialog>
	);
}

export function CorrectDialog({
	fact,
	onClose,
	onDone,
}: {
	fact: FactRow;
	onClose: () => void;
	/** The new fact's id. */
	onDone: (id: string) => void;
}) {
	const toast = useToast();
	const [text, setText] = useState(fact.text);
	const [next, setNext] = useState<string>();
	const { busy, error, setError, go } = useSubmit(() => {});
	const save = () => {
		const result = checked(text);
		if ("problem" in result) {
			if (result.problem === SECRET_REFUSED) setText("");
			return setError(result.problem);
		}
		if (result.line === fact.text) return onClose();
		void go(async () => {
			const made = await trpcClient.memory.facts.correct.mutate({
				id: fact.id,
				text: result.line,
			});
			toast("Corrected", {
				kind: "success",
				sub: "The old wording is in the history.",
			});
			setNext(made.id);
			onDone(made.id);
		});
	};
	return (
		<Dialog
			open={next === undefined}
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Correct the fact"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button variant="primary" loading={busy} onClick={save}>
						Save
					</Button>
				</>
			}
		>
			<label className="label" htmlFor="mf-text">
				The right wording
			</label>
			<Textarea
				id="mf-text"
				className="mf-area"
				rows={3}
				maxLength={Math.max(TEXT_MAX, [...fact.text].length)}
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			<Problem error={error} />
			<p className="mm-p mt12">The old wording stays in the history.</p>
			<p className="mm-p">
				{fact.project === null
					? "After this it counts as written by you."
					: "After this it counts as written by you, and Claude is told it at the start of a session."}
			</p>
		</Dialog>
	);
}

export function ReplaceDialog({
	fact,
	onClose,
	onDone,
}: {
	fact: FactRow;
	onClose: () => void;
	/** The id of the fact that is true now. */
	onDone: (id: string) => void;
}) {
	const toast = useToast();
	const others = useFacts({ project: fact.project, state: "current" })
		.data?.pages.flatMap((page) => page.facts)
		.filter((other) => other.id !== fact.id && other.project === fact.project);
	const [other, setOther] = useState("");
	const [text, setText] = useState("");
	const { busy, error, setError, go } = useSubmit(() => {});
	const save = () => {
		const result = other ? { line: "" } : checked(text);
		if ("problem" in result) {
			if (result.problem === SECRET_REFUSED) setText("");
			return setError(result.problem);
		}
		void go(async () => {
			let by = other;
			// a new wording replaces the old one the way a correction does
			if (other)
				await trpcClient.memory.facts.replace.mutate({
					old: fact.id,
					by: other,
				});
			else
				by = (
					await trpcClient.memory.facts.correct.mutate({
						id: fact.id,
						text: result.line,
					})
				).id;
			toast("Replaced", {
				kind: "success",
				sub: "The old one is in the history.",
			});
			onDone(by);
		});
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Replace with…"
			subtitle={`“${visible(fact.text)}” is no longer true.`}
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button variant="primary" loading={busy} onClick={save}>
						Replace
					</Button>
				</>
			}
		>
			<div className="field">
				<label className="label" htmlFor="mf-other">
					A fact neod already has
				</label>
				<Select
					id="mf-other"
					value={other}
					onChange={(event) => setOther(event.target.value)}
					options={[
						{ value: "", label: "None, I write a new one" },
						...(others ?? []).map((o) => ({
							value: o.id,
							label: visible(o.text),
						})),
					]}
				/>
			</div>
			<div className="field mt12">
				<label className="label" htmlFor="mf-text">
					Or what is true now
				</label>
				<Textarea
					id="mf-text"
					className="mf-area"
					rows={2}
					maxLength={TEXT_MAX}
					disabled={other !== ""}
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
			</div>
			<Problem error={error} />
		</Dialog>
	);
}

export function DeleteFactDialog({
	fact,
	same = [],
	onClose,
	onDone,
}: {
	fact: FactRow;
	/** The others that say the same: they go with it, so their words are shown. */
	same?: FactRow[];
	onClose: () => void;
	onDone: () => void;
}) {
	const toast = useToast();
	const { busy, error, go } = useSubmit(() => {
		toast("Fact deleted", { kind: "success" });
		onDone();
	});
	const drawn = fact.source.type !== "none";
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={
				same.length === 0
					? "Delete this fact?"
					: `Delete all ${same.length + 1} of these?`
			}
			icon="trash"
			tone="bad"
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
						onClick={() =>
							void go(() =>
								trpcClient.memory.facts.delete.mutate({ ids: [fact.id] }),
							)
						}
					>
						Delete
					</Button>
				</>
			}
		>
			<p className="mm-p" dir="auto">
				“{visible(fact.text)}”
			</p>
			{same.length > 0 ? (
				<>
					<p className="mm-p">
						It was said {same.length + 1} times. These go with it:
					</p>
					<SaidWords facts={same} />
				</>
			) : null}
			<p className="mm-p">
				It is gone for good: from the list, from search, from what Claude is
				told and from what the memory tools showed in the Assistant’s chats.
				What you or the Assistant wrote in a chat stays there.
			</p>
			<p className="mm-p">
				{drawn ? "The conversation stays. " : ""}
				neod does not take the same words again by itself. Put in other words
				later, it can come back.
				{fact.replaces
					? " What it replaced stays in the history, as replaced."
					: ""}
			</p>
			<p className="mm-p">
				Older encrypted backups still contain it until those backups expire.
				Restoring a backup does not bring it back.
			</p>
			<p className="t12 dim mt8">
				If it is only wrong, “Mark wrong” keeps neod from learning it again.
			</p>
			<Problem error={error} />
		</Dialog>
	);
}

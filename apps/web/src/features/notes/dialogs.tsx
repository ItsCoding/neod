import type { NoteNode } from "@neo/shared";
import { NoteTitle } from "@neo/shared";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { errorText } from "@/features/settings/format";
import { useUnsaved } from "./db/kept";
import { moveTargets, pathLabel } from "./tree";

/** Asks for the title of a new folder or page, or the new title of an existing one. */
export function TitleDialog({
	title,
	initial = "",
	submitLabel,
	onSubmit,
	onClose,
	label = "Title",
	maxLength = 200,
}: {
	title: string;
	/** The field's label. */
	label?: string;
	maxLength?: number;
	initial?: string;
	submitLabel: string;
	onSubmit: (title: string) => Promise<unknown>;
	onClose: () => void;
}) {
	const [value, setValue] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const input = useRef<HTMLInputElement>(null);
	const parsed = NoteTitle.safeParse(value);
	const problem = parsed.success
		? null
		: (parsed.error.issues[0]?.message ?? "Not a valid title");

	useEffect(() => {
		input.current?.focus();
		input.current?.select();
	}, []);
	useUnsaved(() => value !== initial);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!parsed.success || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await onSubmit(parsed.data);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};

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
						type="submit"
						form="nt-title-form"
						variant="primary"
						loading={busy}
						disabled={
							Boolean(problem) || (initial !== "" && value.trim() === initial)
						}
					>
						{submitLabel}
					</Button>
				</>
			}
		>
			<form id="nt-title-form" onSubmit={submit}>
				<Field
					label={label}
					htmlFor="nt-title-input"
					error={error ?? (value === "" ? undefined : (problem ?? undefined))}
				>
					<Input
						autoFocus
						id="nt-title-input"
						ref={input}
						value={value}
						maxLength={maxLength}
						onChange={(event) => setValue(event.target.value)}
						invalid={Boolean(error)}
					/>
				</Field>
			</form>
		</Dialog>
	);
}

/** Picks the folder to move a note into. The keyboard alternative to dragging. */
export function MoveDialog({
	node,
	nodes,
	onSubmit,
	onClose,
}: {
	node: NoteNode;
	nodes: readonly NoteNode[];
	onSubmit: (parentId: string | null) => Promise<unknown>;
	onClose: () => void;
}) {
	const targets = moveTargets(nodes, node.id);
	const options: { id: string | null; label: string }[] = [
		...(node.parentId === null ? [] : [{ id: null, label: "Top level" }]),
		...targets.map((t) => ({ id: t.id, label: pathLabel(nodes, t.id) })),
	];
	const [choice, setChoice] = useState<string | null | undefined>(
		options[0]?.id,
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (choice === undefined || busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await onSubmit(choice);
			onClose();
		} catch (cause) {
			setError(errorText(cause));
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Move "${node.title}"`}
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						type="submit"
						form="nt-move-form"
						variant="primary"
						loading={busy}
						disabled={choice === undefined}
					>
						Move
					</Button>
				</>
			}
		>
			<form id="nt-move-form" onSubmit={submit}>
				{options.length === 0 ? (
					<p className="muted">There is no other folder to move it into.</p>
				) : (
					<fieldset className="nt-move-list">
						<legend className="sr-only">Move into</legend>
						{options.map((option) => (
							<label className="nt-move-opt" key={option.id ?? "top"}>
								<input
									type="radio"
									name="nt-move-target"
									checked={choice === option.id}
									onChange={() => setChoice(option.id)}
								/>
								<span>{option.label}</span>
							</label>
						))}
					</fieldset>
				)}
				{error ? (
					<div className="err" role="alert">
						{error}
					</div>
				) : null}
			</form>
		</Dialog>
	);
}

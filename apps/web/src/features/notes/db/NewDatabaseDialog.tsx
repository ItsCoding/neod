import {
	NOTES_DB_TEMPLATES,
	type NotesDbTemplate,
	NoteTitle,
} from "@neo/shared";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useUnsaved } from "./kept";
import { plainError } from "./plain-error";

const ICONS: Record<NotesDbTemplate, IconName> = {
	empty: "table",
	todo: "list-todo",
	board: "kanban",
	reading: "book",
};

/** Asks for a name; choosing what to start with makes the database. */
export function NewDatabaseDialog({
	folder,
	onSubmit,
	onClose,
}: {
	/** The folder it goes into; null for the top level. */
	folder: string | null;
	onSubmit(input: {
		title: string;
		template: NotesDbTemplate;
	}): Promise<unknown>;
	onClose(): void;
}) {
	const [title, setTitle] = useState("");
	const [problem, setProblem] = useState<string>();
	const [busy, setBusy] = useState<NotesDbTemplate | null>(null);

	useUnsaved(() => title.trim() !== "");

	const choose = async (template: NotesDbTemplate) => {
		if (busy) return;
		const parsed = NoteTitle.safeParse(title);
		if (!parsed.success) {
			setProblem(parsed.error.issues[0]?.message ?? "Not a valid title");
			return;
		}
		setBusy(template);
		setProblem(undefined);
		try {
			await onSubmit({ title: parsed.data, template });
			onClose();
		} catch (error) {
			setProblem(plainError(error));
			setBusy(null);
		}
	};

	return (
		<Dialog
			footer={
				<Button disabled={busy !== null} onClick={onClose}>
					Cancel
				</Button>
			}
			onOpenChange={(open) => !open && !busy && onClose()}
			open
			phone="full"
			size="lg"
			subtitle={
				folder
					? `A page of its own, in the folder “${folder}”.`
					: "A page of its own, at the top level."
			}
			title="New database"
		>
			<Field error={problem} htmlFor="nt-db-name" label="Name">
				<Input
					id="nt-db-name"
					maxLength={200}
					onChange={(event) => {
						setTitle(event.target.value);
						setProblem(undefined);
					}}
					value={title}
				/>
			</Field>
			<p className="label nt-db-start" id="nt-db-start">
				Start with
			</p>
			<fieldset aria-labelledby="nt-db-start" className="nt-db-templates">
				{NOTES_DB_TEMPLATES.map((template) => (
					<button
						aria-busy={busy === template.id || undefined}
						disabled={busy !== null}
						key={template.id}
						onClick={() => void choose(template.id)}
						type="button"
					>
						<Icon
							name={busy === template.id ? "loader" : ICONS[template.id]}
							spin={busy === template.id}
						/>
						<b>{template.name}</b>
						<span>{template.description}</span>
					</button>
				))}
			</fieldset>
		</Dialog>
	);
}

import {
	BACKUP_NOTE_MAX,
	type BackupKeep,
	type BackupRunTrigger,
	type RetentionPolicy,
} from "@neo/shared";
import { useState } from "react";
import { Field, Input, Select } from "@/components/ui/fields";
import { keepOptions } from "./keep";

export interface NoteValue {
	note: string;
	keep: BackupKeep;
}

/**
 * The note and the time to stay as one form value. Adding a note to a backup that had none selects "Until I delete it",
 * unless the owner has made that choice already.
 */
export function useNoteValue(initial: NoteValue) {
	const [note, setNote] = useState(initial.note);
	const [chosen, setChosen] = useState<BackupKeep>();
	const added = initial.note === "" && note.trim() !== "";
	const keep = chosen ?? (added ? "forever" : initial.keep);
	return { note, keep, setNote, setKeep: setChosen };
}

/** "Note" and "Keep this backup". */
export function NoteFields({
	form,
	trigger,
	retention,
	help,
}: {
	form: ReturnType<typeof useNoteValue>;
	trigger: BackupRunTrigger;
	retention: RetentionPolicy;
	help?: string;
}) {
	return (
		<>
			<Field label="Note" htmlFor="bk-note-text" optional>
				<Input
					id="bk-note-text"
					value={form.note}
					maxLength={BACKUP_NOTE_MAX}
					placeholder="before v5 upgrade"
					autoComplete="off"
					onChange={(event) => form.setNote(event.target.value)}
				/>
			</Field>
			<Field label="Keep this backup" htmlFor="bk-note-keep" help={help}>
				<Select
					id="bk-note-keep"
					value={form.keep}
					options={keepOptions(trigger, retention)}
					onChange={(event) => form.setKeep(event.target.value as BackupKeep)}
				/>
			</Field>
		</>
	);
}

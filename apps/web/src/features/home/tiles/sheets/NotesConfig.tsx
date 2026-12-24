import { NotesTileConfig, readTileConfig } from "@neo/shared";
import { useState } from "react";
import { Radio, Select } from "@/components/ui/fields";
import { useNotesTree } from "@/features/notes/queries";
import { livePages } from "../notes-model";
import type { ConfigSheet } from "../registry";
import { ConfigShell } from "./ConfigShell";

/** Which note the Notes tile shows: the recent notes, or one page the owner picks. */
export const NotesConfig: ConfigSheet = ({ config, onSave, onClose }) => {
	const tree = useNotesTree();
	const pages = livePages(tree.data ?? []);
	const current = readTileConfig(NotesTileConfig, config)?.noteId;
	const [mode, setMode] = useState<"recent" | "one">(
		current ? "one" : "recent",
	);
	const [picked, setPicked] = useState<string | undefined>(current);
	// what the select shows is what is saved: until the owner picks one, the first page (the tree may arrive after the sheet opens)
	// A chosen page that is not offered (gone, or a database) gives way to the first one.
	const noteId = pages.find((p) => p.id === picked)?.id ?? pages[0]?.id ?? "";
	const valid = mode === "recent" || noteId !== "";
	return (
		<ConfigShell
			title="Notes"
			subtitle="Show your recent notes, or keep one page in front of you."
			icon="notebook"
			valid={valid}
			onSave={() => onSave(mode === "recent" ? {} : { noteId })}
			onClose={onClose}
		>
			<fieldset className="hm-choices">
				<legend className="sr-only">What the tile shows</legend>
				<Radio
					name="notes-mode"
					label="Recent notes"
					checked={mode === "recent"}
					onChange={() => setMode("recent")}
				/>
				<Radio
					name="notes-mode"
					label="One note"
					checked={mode === "one"}
					onChange={() => setMode("one")}
					disabled={pages.length === 0}
					desc={pages.length === 0 ? "There are no notes yet." : undefined}
				/>
			</fieldset>
			{mode === "one" && pages.length > 0 ? (
				<label className="hm-pick" htmlFor="hm-note-pick">
					<span>Note</span>
					<Select
						id="hm-note-pick"
						value={noteId}
						onChange={(e) => setPicked(e.target.value)}
						options={pages.map((p) => ({ value: p.id, label: p.title }))}
					/>
				</label>
			) : null}
		</ConfigShell>
	);
};

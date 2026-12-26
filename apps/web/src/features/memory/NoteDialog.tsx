import { dayOf } from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/fields";
import { errorText } from "@/lib/errors";
import { visible } from "./safe-text";

/** A note of the owner's on the timeline: today's stands at the moment it is written, an earlier day's at noon. */
export function NoteDialog({
	dayEnds,
	project,
	projects,
	onSave,
	onClose,
}: {
	dayEnds: number;
	/** Chosen beforehand: the project the timeline is filtered by. */
	project: string;
	projects: { id: string; name: string }[];
	onSave: (note: {
		project: string | null;
		at: number;
		text: string;
	}) => Promise<void>;
	onClose: () => void;
}) {
	const today = dayOf(Date.now(), dayEnds);
	const [text, setText] = useState("");
	const [day, setDay] = useState(today);
	const [chosen, setChosen] = useState(project);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const save = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onSave({
				project: chosen || null,
				at:
					day === today || !day
						? Date.now()
						: new Date(`${day}T12:00:00`).getTime(),
				text: text.trim(),
			});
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
			icon="notebook"
			title="Add a note to the timeline"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={text.trim() === ""}
						onClick={() => void save()}
					>
						Add note
					</Button>
				</>
			}
		>
			<Field label="Note" htmlFor="note-text">
				<Textarea
					id="note-text"
					rows={3}
					maxLength={2000}
					placeholder="What should you remember about this day?"
					value={text}
					onChange={(event) => setText(event.target.value)}
				/>
			</Field>
			<Field label="Day" htmlFor="note-day">
				<Input
					id="note-day"
					type="date"
					max={today}
					value={day}
					onChange={(event) => setDay(event.target.value)}
				/>
			</Field>
			<Field label="Project" htmlFor="note-project" optional>
				<Select
					id="note-project"
					value={chosen}
					onChange={(event) => setChosen(event.target.value)}
					options={[
						{ value: "", label: "No project" },
						...projects.map((p) => ({ value: p.id, label: visible(p.name) })),
					]}
				/>
			</Field>
			{error ? (
				<Banner kind="error" title="Not saved">
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}

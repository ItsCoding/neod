// The chip of a date in a line, and the field that changes its day.

import { CalendarIcon } from "lucide-react";
import { PathApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useReadOnly,
	useSelected,
} from "platejs/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { useNoteEditorEnv } from "../context";
import { formatDay, fullDay, isDay, setDay } from "../date-chip";
import { sideOf, sourceOf } from "../drawn-transforms";
import { focusText } from "../focus-text";
import "./text.css";

export function DateElement(props: PlateElementProps) {
	const element = props.element as TElement;
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const selected = useSelected();
	const [open, setOpen] = useState(false);
	// The editor has no selection while the field is open: it would take the keyboard back after a write.
	const writing = open && !readOnly;
	useEffect(() => {
		if (writing) editor.tf.deselect();
	}, [writing, editor]);

	// The field writes when it closes, not at every key.
	const draft = useRef<string | null>(null);
	const shownNow = useRef(element);
	shownNow.current = element;
	const { notify } = useNoteEditorEnv();
	/** Writes the day that was chosen; the place of the date when it was written. */
	const commit = () => {
		const day = draft.current;
		draft.current = null;
		const now = shownNow.current;
		if (day === null || day === sourceOf(now) || editor.dom.readOnly) return;
		const at = editor.api.findPath(now);
		if (!at || editor.api.node(at)?.[0] !== now) {
			notify("That date was changed meanwhile.", "info");
			return;
		}
		setDay(editor, at, day);
		return at;
	};
	const committing = useRef(commit);
	committing.current = commit;
	// The page is left with the field open: before the connection to it is closed.
	useLayoutEffect(() => {
		const leave = () => void committing.current();
		// (captured: before what keeps the unsent text hears of it, which was registered earlier)
		window.addEventListener("pagehide", leave, true);
		return () => {
			window.removeEventListener("pagehide", leave, true);
			leave();
		};
	}, []);

	// Closed with a key: the cursor goes on after the date, at once. The popover is on the screen for a moment longer
	// (it fades out) and only then would give the keyboard back, with what was typed meanwhile gone.
	const byKey = useRef(false);
	const leaveByKey = () => {
		byKey.current = true;
		const at = commit() ?? editor.api.findPath(element);
		setOpen(false);
		const after = at && editor.api.start(PathApi.next(at));
		if (after) editor.tf.select(after);
		focusText(editor);
	};
	const close = () => {
		commit();
		setOpen(false);
	};

	// Only a comparison of versions has two days.
	const before = sideOf(element, "added");
	const after = sideOf(element, "removed");
	const day = after || before || sourceOf(element);
	const shown =
		before && after && before !== after ? (
			<>
				<del>{formatDay(before)}</del> <ins>{formatDay(after)}</ins>
			</>
		) : (
			formatDay(day)
		);
	const inside = (
		<>
			<CalendarIcon aria-hidden />
			{shown}
		</>
	);
	const look = selected ? "nt-date is-selected" : "nt-date";

	return (
		<PlateElement
			{...props}
			as="span"
			attributes={{
				...props.attributes,
				"data-plate-open-context-menu": true,
			}}
		>
			{readOnly ? (
				<span className={look} contentEditable={false}>
					{inside}
				</span>
			) : (
				<Popover
					onOpenChange={(next) => {
						if (!next) return close();
						byKey.current = false;
						setOpen(true);
					}}
					open={open}
				>
					<PopoverTrigger asChild>
						<button
							aria-label={`Date ${fullDay(day)}`}
							className={look}
							contentEditable={false}
							type="button"
						>
							{inside}
						</button>
					</PopoverTrigger>
					<PopoverContent
						align="start"
						className="w-auto p-2"
						// The keyboard is in the text already: not back to the date's button.
						onCloseAutoFocus={(event) => {
							if (byKey.current) event.preventDefault();
						}}
						onEscapeKeyDown={(event) => {
							event.preventDefault();
							leaveByKey();
						}}
					>
						<label className="block font-medium text-muted-foreground text-xs">
							Day
							<input
								className="mt-1 block rounded-md border border-input bg-background p-1.5 text-foreground text-sm"
								defaultValue={day}
								onChange={(event) => {
									if (isDay(event.target.value))
										draft.current = event.target.value;
								}}
								onKeyDown={(event) => {
									event.stopPropagation();
									if (event.key === "Enter") {
										event.preventDefault();
										leaveByKey();
									}
								}}
								type="date"
							/>
						</label>
					</PopoverContent>
				</Popover>
			)}
			{props.children}
		</PlateElement>
	);
}

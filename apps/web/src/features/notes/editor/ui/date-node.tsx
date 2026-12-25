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
import { useEffect, useRef, useState } from "react";

import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { formatDay, fullDay, isDay } from "../date-chip";
import { sideOf, sourceOf, writeSource } from "../drawn-transforms";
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

	// Closed with a key: the cursor goes on after the date.
	const byKey = useRef(false);
	const goOn = (event: Event) => {
		if (!byKey.current) return;
		byKey.current = false;
		event.preventDefault();
		const at = editor.api.findPath(element);
		const after = at && editor.api.start(PathApi.next(at));
		if (after) editor.tf.select(after);
		editor.tf.focus();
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
				<Popover onOpenChange={setOpen} open={open}>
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
						onCloseAutoFocus={goOn}
						onEscapeKeyDown={() => {
							byKey.current = true;
						}}
					>
						<label className="block font-medium text-muted-foreground text-xs">
							Day
							<input
								className="mt-1 block rounded-md border border-input bg-background p-1.5 text-foreground text-sm"
								defaultValue={day}
								onChange={(event) => {
									if (isDay(event.target.value))
										writeSource(editor, element, event.target.value);
								}}
								onKeyDown={(event) => {
									event.stopPropagation();
									if (event.key === "Enter") {
										event.preventDefault();
										byKey.current = true;
										setOpen(false);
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

import { useState } from "react";
import { useWindowCloseGuard } from "@/lib/window";

/** Placeholder app (M2): a note that asks before the window closes with unsaved text. */
export default function Notes() {
	const [text, setText] = useState("");
	useWindowCloseGuard(
		text.trim() === "" ? null : "This note has not been saved.",
	);
	return (
		<div className="wm-demo">
			<label htmlFor="note-text" className="sr-only">
				Note
			</label>
			<textarea
				id="note-text"
				className="wm-demo-note"
				placeholder="Write something…"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
		</div>
	);
}

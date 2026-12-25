// Inside the editor of a Memory page: hands the editor the words of neod's paragraphs, for what is copied out of the page,
// and says when the page refers to other paragraphs than before (the owner took one over or off, or a night wrote).

import { useEditorRef, useEditorSelector } from "platejs/react";
import { useEffect, useRef } from "react";
import { useMemoryNote } from "@/features/memory/pages/context";
import { refIds, shownParagraphs } from "@/features/memory/pages/model";
import { rememberTexts } from "../plugins/memory-kit";

export function MemoryBridge() {
	const note = useMemoryNote();
	const page = note?.kind === "page" ? note : null;
	const view = page?.view;
	const changed = page?.changed;
	const editor = useEditorRef();
	const refs = useEditorSelector((e) => refIds(e.children).join(" "), []);

	useEffect(() => {
		if (view)
			rememberTexts(
				editor,
				new Map([...shownParagraphs(view).values()].map((p) => [p.id, p.text])),
			);
	}, [editor, view]);

	const seen = useRef(refs);
	useEffect(() => {
		if (seen.current !== refs) changed?.();
		seen.current = refs;
	}, [refs, changed]);

	return null;
}

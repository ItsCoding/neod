// The emojis that fit what is typed after ":", in a small list at the cursor (on a phone at the bottom).
import {
	useEditorPlugin,
	useEditorReadOnly,
	useEditorSelector,
	usePluginOption,
} from "platejs/react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	askers,
	type Emoji,
	EmojiPlugin,
	placeOf,
	queryAt,
	searchEmoji,
} from "../emoji";
import { cursorPlace } from "./cursor-place";
import "./text.css";

const PER_ROW = 8;

export function EmojiPopup() {
	const { editor, setOption } = useEditorPlugin(EmojiPlugin);
	const readOnly = useEditorReadOnly();
	const asking = usePluginOption(EmojiPlugin, "asking");
	const query = useEditorSelector(
		(e) => (asking ? queryAt(e, asking) : null),
		[asking],
	);
	const [found, setFound] = useState<{ query: string; list: Emoji[] }>();
	const [active, setActive] = useState(0);
	// The names could not be fetched (offline, and never used here before).
	const [missing, setMissing] = useState(false);
	const active_ = useRef(active);
	active_.current = active;

	useEffect(() => {
		askers.set(editor, (next) => setOption("asking", next));
		return () => {
			askers.delete(editor);
		};
	}, [editor, setOption]);

	// What is no longer typed is not asked for any more.
	useEffect(() => {
		if (asking && query === null) setOption("asking", null);
	}, [asking, query, setOption]);

	useEffect(() => {
		if (query === null) {
			setFound(undefined);
			return;
		}
		let current = true;
		void searchEmoji(query).then(
			(list) => {
				if (!current) return;
				setFound({ query, list });
				setActive(0);
				setMissing(false);
			},
			() => {
				if (current) setMissing(true);
			},
		);
		return () => {
			current = false;
		};
	}, [query]);

	// `asking` too: the selector keeps its last answer until the page changes.
	const list = asking && !readOnly && query !== null ? (found?.list ?? []) : [];

	const pick = (emoji: Emoji) => {
		const { selection } = editor;
		if (!asking || !selection) return;
		setOption("asking", null);
		editor.tf.delete({ at: { anchor: asking.at, focus: selection.anchor } });
		editor.tf.insertText(emoji.native);
		editor.tf.focus();
	};

	const keys = useRef<(event: KeyboardEvent) => void>(() => {});
	keys.current = (event) => {
		const step: Record<string, number> = {
			ArrowRight: 1,
			ArrowLeft: -1,
			ArrowDown: PER_ROW,
			ArrowUp: -PER_ROW,
		};
		if (event.key in step) {
			setActive(
				Math.max(
					0,
					Math.min(list.length - 1, active_.current + (step[event.key] ?? 0)),
				),
			);
		} else if (event.key === "Enter" || event.key === "Tab") {
			const chosen = list[active_.current];
			if (chosen) pick(chosen);
		} else if (event.key === "Escape") {
			if (asking) setOption("closed", placeOf(asking));
			setOption("asking", null);
		} else return;
		event.preventDefault();
		event.stopPropagation();
	};
	// Before the page and its shortcuts: an open list has the arrows, Enter and Escape.
	const shown = list.length > 0;
	useEffect(() => {
		if (!shown) return;
		const page = editor.api.toDOMNode(editor);
		const onKey = (event: KeyboardEvent) => {
			if (page?.contains(event.target as Node)) keys.current(event);
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [shown, editor]);

	if (missing && asking && !readOnly && query !== null)
		return createPortal(
			<div
				aria-label="Emoji"
				className="nt-emoji is-missing"
				role="status"
				style={cursorPlace()}
			>
				The emoji names are not loaded on this device. Reload the page once the
				panel can be reached.
			</div>,
			document.body,
		);
	if (list.length === 0) return null;
	return createPortal(
		<div
			aria-label="Emoji"
			className="nt-emoji ignore-click-outside/toolbar"
			role="listbox"
			style={cursorPlace()}
			tabIndex={-1}
		>
			{list.map((emoji, i) => (
				<button
					aria-label={emoji.name}
					aria-selected={i === active}
					key={emoji.id}
					onClick={() => pick(emoji)}
					// the cursor stays in the page
					onMouseDown={(event) => event.preventDefault()}
					role="option"
					tabIndex={-1}
					title={emoji.name}
					type="button"
				>
					{emoji.native}
				</button>
			))}
			<span aria-live="polite" className="sr-only">
				{list[active]?.name}
			</span>
		</div>,
		document.body,
	);
}

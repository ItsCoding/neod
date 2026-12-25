// The search of the page: its bar under the toolbar, its button, and Ctrl+F while the page has the keyboard.

import {
	ChevronDownIcon,
	ChevronUpIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import type { TRange } from "platejs";
import {
	useEditorPlugin,
	useEditorReadOnly,
	useEditorSelector,
	usePluginOption,
} from "platejs/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/features/notes/editor/ui/button";
import { FindPlugin, findMatches, replaceAll } from "../find";
import { focusText } from "../focus-text";
import { reveal } from "../reveal";
import { ToolbarButton } from "./toolbar";
import "./text.css";

export function FindToolbarButton() {
	const { setOption } = useEditorPlugin(FindPlugin);
	const open = usePluginOption(FindPlugin, "open");
	return (
		<ToolbarButton
			aria-label="Find in page"
			onClick={() => setOption("open", !open)}
			pressed={open}
			tooltip="Find in page (Ctrl+F)"
		>
			<SearchIcon />
		</ToolbarButton>
	);
}

const NONE: TRange[] = [];

export function FindBar() {
	const { editor, setOption } = useEditorPlugin(FindPlugin);
	const readOnly = useEditorReadOnly();
	const open = usePluginOption(FindPlugin, "open");
	const query = usePluginOption(FindPlugin, "query");
	const [chosen, setChosen] = useState(0);
	// Counted up when the owner asks to be taken to the match: a change of the page alone never scrolls it.
	const [asked, setAsked] = useState(0);
	const [by, setBy] = useState("");
	const bar = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const matches = useEditorSelector(
		(e) => (open ? findMatches(e, query) : NONE),
		[open, query],
		{ equalityFn: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
	);
	const at = Math.min(chosen, Math.max(0, matches.length - 1));
	// `open` and `query` too: the selector keeps its last answer until the page changes.
	const current = open && query ? (matches[at] ?? null) : null;
	const currentKey = JSON.stringify(current);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the key says when the range is another one
	useEffect(() => {
		setOption("current", current);
		editor.api.redecorate();
	}, [currentKey, open, query]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when asked for, with what matches then
	useEffect(() => {
		if (!open) return;
		// read now: `matches` may still be those of the search before
		const found = findMatches(editor, query);
		const shown = found[Math.min(chosen, found.length - 1)];
		if (shown) reveal(editor, shown.anchor.path);
	}, [asked, open, query]);

	useEffect(() => {
		if (open) field.current?.select();
	}, [open]);

	// Ctrl+F is the page's while the keyboard is in it; after Escape it is the browser's until the page is used again.
	const state = useRef({ inPage: false, given: false });
	useEffect(() => {
		const page = () => editor.api.toDOMNode(editor);
		const within = (target: EventTarget | null) =>
			!!page()?.contains(target as Node) ||
			!!bar.current?.contains(target as Node);
		const onPointer = (event: Event) => {
			state.current.inPage = within(event.target);
			if (state.current.inPage) state.current.given = false;
		};
		const onKey = (event: KeyboardEvent) => {
			const mine =
				within(event.target) ||
				(event.target === document.body && state.current.inPage);
			if (
				(event.ctrlKey || event.metaKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === "f"
			) {
				if (!mine || state.current.given) return;
				event.preventDefault();
				setOption("open", true);
				field.current?.select();
			} else if (
				page()?.contains(event.target as Node) &&
				!event.ctrlKey &&
				!event.metaKey &&
				!["Escape", "Control", "Meta", "Shift", "Alt"].includes(event.key)
			)
				state.current.given = false;
		};
		window.addEventListener("pointerdown", onPointer, true);
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("pointerdown", onPointer, true);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [editor, setOption]);

	if (!open) return null;

	const go = (step: number) => {
		if (matches.length === 0) return;
		setChosen((at + step + matches.length) % matches.length);
		setAsked((n) => n + 1);
	};
	// The next match is shown after one was replaced.
	const replaceOne = () => {
		if (!current) return;
		replaceAll(editor, [current], by);
		setAsked((n) => n + 1);
	};
	const close = () => {
		setOption("open", false);
		if (readOnly) return;
		// The cursor goes to what was looked at.
		if (current) editor.tf.select(current);
		focusText(editor);
	};
	const onEscape = (event: React.KeyboardEvent) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		state.current.given = true;
		close();
	};

	return (
		<search
			aria-label="Find and replace"
			className="nt-find"
			onKeyDown={onEscape}
			ref={bar}
		>
			<input
				aria-label="Find in this page"
				// biome-ignore lint/a11y/noAutofocus: the field was asked for
				autoFocus
				className="nt-find-field"
				onChange={(event) => {
					setOption("query", event.target.value);
					setChosen(0);
				}}
				onKeyDown={(event) => {
					if (event.key !== "Enter") return;
					event.preventDefault();
					go(event.shiftKey ? -1 : 1);
				}}
				placeholder="Find"
				ref={field}
				type="search"
				value={query}
			/>
			<span
				aria-live="polite"
				className="nt-find-count"
				data-testid="find-count"
			>
				{!query
					? ""
					: matches.length
						? `${at + 1} of ${matches.length}`
						: "No match"}
			</span>
			<Button
				aria-label="Previous match"
				className="size-7 p-0"
				onClick={() => go(-1)}
				variant="ghost"
			>
				<ChevronUpIcon />
			</Button>
			<Button
				aria-label="Next match"
				className="size-7 p-0"
				onClick={() => go(1)}
				variant="ghost"
			>
				<ChevronDownIcon />
			</Button>
			{readOnly ? null : (
				<span className="nt-find-replace">
					<input
						aria-label="Replace with"
						className="nt-find-field"
						onChange={(event) => setBy(event.target.value)}
						onKeyDown={(event) => {
							if (event.key !== "Enter") return;
							event.preventDefault();
							replaceOne();
						}}
						placeholder="Replace with"
						value={by}
					/>
					<Button
						className="h-7 px-2"
						disabled={!current}
						onClick={replaceOne}
						variant="outline"
					>
						Replace
					</Button>
					<Button
						className="h-7 px-2"
						disabled={!current}
						onClick={() => replaceAll(editor, matches, by)}
						variant="outline"
					>
						Replace all
					</Button>
				</span>
			)}
			<Button
				aria-label="Close the search"
				className="ml-auto size-7 p-0"
				onClick={close}
				variant="ghost"
			>
				<XIcon />
			</Button>
		</search>
	);
}

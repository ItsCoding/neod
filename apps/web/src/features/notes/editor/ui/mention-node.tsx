// A mention in a line: the name neod has now (else the stored one), the state as shape and word, and a card with the way
// to it. What a page holds is only ever text here: a kind and an id that neod could not have made are not asked about.
import {
	type MentionRef,
	mentionRefOf,
	type NoteNode,
	PAGE_TARGET,
	type ThingKind,
} from "@neo/shared";
import clsx from "clsx";
import { NodeApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
} from "platejs/react";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { usePages } from "../../mentions/scope";
import { noteHref } from "../../NotesPage";
import { ThingCard, ThingDot, useThing } from "../../things/react";
import { isSelf, THING_INFO } from "../../things/words";
import { refocus } from "../mention-transforms";
import "./mentions.css";

type ThingRef = { kind: ThingKind; ref: string };

/** The chip, with what it opens. */
function Chip({
	icon,
	name,
	label,
	words,
	gone,
	children,
	card,
}: {
	icon: React.ComponentProps<typeof Icon>["name"];
	name: string;
	label: string;
	/** The state in words; null while nothing is known. */
	words: string | null;
	gone?: boolean;
	children?: React.ReactNode;
	card: () => React.ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const editor = useEditorRef();
	// Escape goes back to the text, where the cursor was. The chip is drawn anew when its card closes, so nothing else
	// knows where the focus belongs; after the card's own handling of it, which runs first.
	const back = useRef(false);
	useEffect(() => {
		if (open || !back.current) return;
		back.current = false;
		setTimeout(() => refocus(editor as never), 0);
	}, [open, editor]);
	const said = [name, label, words].filter(Boolean).join(", ");
	const chip = (
		<button
			aria-label={said}
			className={clsx("nt-chip", gone && "is-gone")}
			onClick={() => setOpen((now) => !now)}
			// the cursor of the page stays where it is
			onMouseDown={(event) => event.preventDefault()}
			title={words ? `${name}: ${words}` : name}
			type="button"
		>
			<Icon name={icon} size="xs" />
			<span className="nt-chip-n">{name}</span>
			{children}
		</button>
	);
	// A popover only once it is wanted: a page may hold hundreds of mentions.
	if (!open) return chip;
	return (
		<Popover onOpenChange={setOpen} open>
			<PopoverTrigger asChild>{chip}</PopoverTrigger>
			<PopoverContent
				align="start"
				className="nt-mention-card"
				contentEditable={false}
				onEscapeKeyDown={() => {
					back.current = true;
				}}
				// "Open" leads away; the card must not stay over what it led to.
				onClick={(event) => {
					if ((event.target as Element).closest("button")) setOpen(false);
				}}
			>
				{card()}
			</PopoverContent>
		</Popover>
	);
}

function ThingChip({ target, name }: { target: ThingRef; name: string }) {
	const ref = { kind: target.kind, id: target.ref };
	const thing = useThing(ref);
	const shown = thing?.name ?? name;
	const self = isSelf(ref);
	const info = THING_INFO[target.kind];
	const aside =
		thing?.state === "gone"
			? "no longer there"
			: thing?.state === "hidden"
				? "not visible here"
				: null;
	return (
		<Chip
			card={() => <ThingCard autoFocus value={{ ...ref, name }} />}
			gone={thing?.state === "gone"}
			icon={self ? "monitor" : info.icon}
			label={self ? "This server" : info.label}
			name={shown}
			words={thing?.word ?? null}
		>
			{thing ? <ThingDot state={thing.state} /> : null}
			{aside ? <small className="nt-chip-aside">{aside}</small> : null}
		</Chip>
	);
}

const pageState = (node: NoteNode | undefined, known: boolean) =>
	!known
		? null
		: !node
			? "No longer there"
			: node.trashedAt !== null
				? "In the Trash"
				: null;

function PageChip({ id, name }: { id: string; name: string }) {
	const pages = usePages();
	const go = useGo();
	const node = pages?.get(id);
	const state = pageState(node, pages !== null);
	const shown = node?.title ?? name;
	return (
		<Chip
			card={() => (
				<div className="th-card">
					<div className="th-card-h">
						<Icon name="file-text" size="sm" />
						<b className="truncate">{shown}</b>
						<span className="dim t12">Page</span>
					</div>
					{state ? (
						<p className="dim t12">
							{state === "In the Trash"
								? "It is in the Trash."
								: "It was deleted. The name stays here."}
						</p>
					) : (
						<Button
							data-autofocus
							icon="arrow-up-right"
							onClick={() => go(noteHref(id))}
							size="sm"
							variant="primary"
						>
							Open
						</Button>
					)}
				</div>
			)}
			gone={state !== null}
			icon="file-text"
			label="Page"
			name={shown}
			words={state}
		>
			{state ? (
				<small className="nt-chip-aside">
					{state === "In the Trash" ? "in the Trash" : "no longer there"}
				</small>
			) : null}
		</Chip>
	);
}

export function MentionElement(props: PlateElementProps) {
	const element = props.element as TElement;
	const name = NodeApi.string(element);
	const named: MentionRef | null = mentionRefOf(element);
	return (
		<PlateElement {...props} as="span" className="nt-mention">
			<span contentEditable={false}>
				{named === null ? (
					<span className="nt-chip-plain">{name}</span>
				) : named.kind === PAGE_TARGET ? (
					<PageChip id={named.ref} name={name} />
				) : (
					<ThingChip
						name={name}
						target={{ kind: named.kind, ref: named.ref }}
					/>
				)}
			</span>
			{props.children}
		</PlateElement>
	);
}

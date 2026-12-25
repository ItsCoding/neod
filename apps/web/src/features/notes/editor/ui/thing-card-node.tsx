// A live card: a machine, a stack or a backup as a block, with its state now, a few numbers and the way to it.
import {
	CARD_KINDS,
	mentionRefOf,
	type NotesThing,
	type NotesThingFact,
	PAGE_TARGET,
	type ThingKind,
} from "@neo/shared";
import { NodeApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useReadOnly,
} from "platejs/react";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/features/notes/editor/ui/dropdown-menu";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@/features/notes/editor/ui/popover";
import { formatShortDateTime } from "@/lib/format";
import { arrows } from "../../db/CellEditor";
import { thingGroups, useFound } from "../../db/ThingPicker";
import {
	staleWords,
	ThingState,
	useFeedIfAny,
	useStaleSince,
	useThing,
} from "../../things/react";
import { isSelf, THING_INFO } from "../../things/words";
import { focusText } from "../focus-text";
import { cardToMention, setCard } from "../mention-transforms";
import "./mentions.css";

const factText = (fact: NotesThingFact) =>
	fact.at !== undefined ? formatShortDateTime(fact.at) : (fact.value ?? "");

/** The things a card can show, searched; picking one changes the card. */
function Chooser({ onPick }: { onPick: (thing: NotesThing) => void }) {
	const [query, setQuery] = useState("");
	const { found, problem } = useFound(query, [...CARD_KINDS]);
	return (
		<>
			<div className="menu-h">Show which thing?</div>
			<div className="db-edit">
				<input
					aria-label="Search neod's things"
					className="control db-input"
					data-autofocus
					maxLength={100}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "ArrowDown") return;
						event.preventDefault();
						event.currentTarget
							.closest(".nt-choose")
							?.querySelector<HTMLElement>('[role="option"]')
							?.focus();
					}}
					placeholder="Search"
					value={query}
				/>
			</div>
			<div
				aria-label="Things"
				className="db-things scroll-thin"
				onKeyDown={arrows}
				role="listbox"
			>
				{thingGroups(found?.things ?? []).map((group) => (
					// biome-ignore lint/a11y/useSemanticElements: a group of options inside a list box
					<div aria-label={group.heading} key={group.heading} role="group">
						<div aria-hidden="true" className="menu-h">
							{group.heading}
						</div>
						{group.things.map((thing) => (
							<button
								aria-selected={false}
								className="menu-item"
								key={`${thing.kind}:${thing.id}`}
								onClick={() => onPick(thing)}
								role="option"
								type="button"
							>
								<Icon
									name={isSelf(thing) ? "monitor" : THING_INFO[thing.kind].icon}
								/>
								<span className="truncate">{thing.name}</span>
								<span className="menu-r">
									<ThingState thing={thing} />
								</span>
							</button>
						))}
					</div>
				))}
			</div>
			{problem ? (
				<p className="err db-note" role="alert">
					{problem}
				</p>
			) : null}
		</>
	);
}

function CardBody({
	element,
	kind,
	id,
	name,
}: {
	element: TElement;
	kind: ThingKind;
	id: string;
	name: string;
}) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const ref = { kind, id };
	const thing = useThing(ref);
	const since = useStaleSince();
	const feed = useFeedIfAny();
	const go = useGo();
	const [choosing, setChoosing] = useState(false);
	const self = isSelf(ref);
	const info = THING_INFO[kind];
	const shown = thing?.name ?? name;
	const href = thing?.href;

	const pick = (next: NotesThing) => {
		if (next.name === null) return;
		feed?.put(next);
		setCard(editor as never, element, next.kind, next.id, next.name);
		setChoosing(false);
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: a block of the page, not a form
		<div
			aria-label={`${shown}, ${info.label}`}
			className="nt-card"
			// Escape goes from the card's buttons back to the text; an open menu takes it first.
			onKeyDown={(event) => {
				if (event.key !== "Escape" || event.defaultPrevented) return;
				event.preventDefault();
				focusText(editor as never);
			}}
			role="group"
		>
			<Popover onOpenChange={setChoosing} open={choosing}>
				<PopoverAnchor asChild>
					<header>
						<Icon name={self ? "monitor" : info.icon} size="sm" />
						<b className="truncate">{shown}</b>
						<span className="dim t12">{self ? "This server" : info.label}</span>
						<span className="nt-card-end">
							{thing ? (
								<ThingState thing={thing} />
							) : (
								<span className="dim">…</span>
							)}
							{readOnly ? null : (
								<DropdownMenu modal={false}>
									<DropdownMenuTrigger asChild>
										<Button
											aria-label="Card menu"
											icon="more-horizontal"
											size="sm"
											variant="ghost"
										/>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										<DropdownMenuItem onSelect={() => setChoosing(true)}>
											Choose another thing…
										</DropdownMenuItem>
										<DropdownMenuItem
											onSelect={() => cardToMention(editor as never, element)}
										>
											Show as a mention in the text
										</DropdownMenuItem>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											onSelect={() => editor.tf.removeNodes({ at: element })}
										>
											Remove this block
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</span>
					</header>
				</PopoverAnchor>
				<PopoverContent align="end" className="nt-choose">
					<Chooser onPick={pick} />
				</PopoverContent>
			</Popover>
			<div className="nt-card-b">
				{thing?.state === "gone" ? (
					<p className="dim t12">It was deleted. The name stays here.</p>
				) : thing?.state === "hidden" ? (
					<p className="dim t12">From this network neod shows the name only.</p>
				) : (
					(thing?.facts ?? []).map((fact) => (
						<div className="nt-fact" key={fact.label}>
							<small>{fact.label}</small>
							<span>{factText(fact)}</span>
						</div>
					))
				)}
				<span className="nt-card-sp" />
				{since === null ? null : (
					<span className="dim t12">{staleWords(since)}</span>
				)}
				{href ? (
					<Button icon="arrow-up-right" onClick={() => go(href)} size="sm">
						Open
					</Button>
				) : null}
			</div>
		</div>
	);
}

export function ThingCardElement(props: PlateElementProps) {
	const element = props.element as TElement;
	const name = NodeApi.string(element);
	const named = mentionRefOf(element);
	return (
		<PlateElement {...props} className="py-1">
			<div contentEditable={false}>
				{named && named.kind !== PAGE_TARGET ? (
					<CardBody
						element={element}
						id={named.ref}
						kind={named.kind}
						name={name}
					/>
				) : (
					<div className="nt-card nt-card-b">{name}</div>
				)}
			</div>
			{props.children}
		</PlateElement>
	);
}

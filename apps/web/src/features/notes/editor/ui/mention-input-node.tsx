// The list behind "@": pages, and neod's things in groups with each state. For a live card the same list, with the things a
// card is for.
import { CARD_KINDS, type NotesThing, PAGE_TARGET } from "@neo/shared";
import type { TElement } from "platejs";
import { PlateElement, type PlateElementProps } from "platejs/react";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { thingGroups, useFound } from "../../db/ThingPicker";
import { usePages } from "../../mentions/scope";
import { ThingState, useFeedIfAny } from "../../things/react";
import { isSelf, kindList, THING_INFO } from "../../things/words";
import { putCard, putMention } from "../mention-transforms";
import { useKeyboardBack } from "../use-keyboard-back";
import {
	InlineCombobox,
	InlineComboboxContent,
	InlineComboboxEmpty,
	InlineComboboxGroup,
	InlineComboboxGroupLabel,
	InlineComboboxInput,
	InlineComboboxItem,
} from "./inline-combobox";
import "./mentions.css";

/** The most pages offered at once. */
const PAGES_SHOWN = 8;

export function MentionInputElement(props: PlateElementProps) {
	const { editor } = props;
	const element = props.element as TElement & { card?: unknown };
	const card = element.card === true;
	const [query, setQuery] = useState("");
	const { found, problem } = useFound(
		// the server takes no longer question
		query.slice(0, 100),
		card ? [...CARD_KINDS] : undefined,
	);
	const feed = useFeedIfAny();
	const needle = query.trim().toLocaleLowerCase();
	const pages = [...(usePages()?.values() ?? [])]
		.filter(
			(node) =>
				!card &&
				node.kind === "page" &&
				node.trashedAt === null &&
				node.title.toLocaleLowerCase().includes(needle),
		)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, PAGES_SHOWN);

	const keyboardBack = useKeyboardBack();
	const pick = (thing: NotesThing) => {
		if (thing.name === null) return;
		feed?.put(thing);
		if (!card) return putMention(editor, thing.kind, thing.id, thing.name);
		putCard(editor, thing.kind, thing.id, thing.name);
		// The line behind the card is new: the keyboard goes there once this field is gone.
		keyboardBack();
	};

	return (
		<PlateElement {...props} as="span">
			<InlineCombobox
				element={element}
				filter={false}
				setValue={setQuery}
				showTrigger={!card}
				trigger={card ? "" : "@"}
			>
				<InlineComboboxInput
					aria-label={card ? "Choose what the card shows" : "Mention"}
				/>
				<InlineComboboxContent className="nt-at">
					<InlineComboboxEmpty>
						{problem ?? (found ? "Nothing found." : "Looking…")}
					</InlineComboboxEmpty>
					{pages.length ? (
						<InlineComboboxGroup>
							<InlineComboboxGroupLabel>Pages</InlineComboboxGroupLabel>
							{pages.map((node) => (
								<InlineComboboxItem
									key={node.id}
									onClick={() =>
										putMention(editor, PAGE_TARGET, node.id, node.title)
									}
									value={`page:${node.id}`}
								>
									<Icon name="file-text" size="sm" />
									<span className="truncate nt-at-n">{node.title}</span>
								</InlineComboboxItem>
							))}
						</InlineComboboxGroup>
					) : null}
					{thingGroups(found?.things ?? []).map((group) => (
						<InlineComboboxGroup key={group.heading}>
							<InlineComboboxGroupLabel>
								{group.heading}
							</InlineComboboxGroupLabel>
							{group.things.map((thing) => (
								<InlineComboboxItem
									focusEditor={!card}
									key={`${thing.kind}:${thing.id}`}
									onClick={() => pick(thing)}
									value={`${thing.kind}:${thing.id}`}
								>
									<Icon
										name={
											isSelf(thing) ? "monitor" : THING_INFO[thing.kind].icon
										}
										size="sm"
									/>
									<span className="truncate nt-at-n">{thing.name}</span>
									<span className="nt-at-s">
										<ThingState thing={thing} />
									</span>
								</InlineComboboxItem>
							))}
						</InlineComboboxGroup>
					))}
					{found?.hidden.length ? (
						<p className="dim t11 nt-at-note">
							{kindList(found.hidden)} are not visible from this network.
						</p>
					) : null}
					{found?.unavailable.length ? (
						<p className="dim t11 nt-at-note">
							{kindList(found.unavailable)} could not be read just now.
						</p>
					) : null}
				</InlineComboboxContent>
			</InlineCombobox>
			{props.children}
		</PlateElement>
	);
}

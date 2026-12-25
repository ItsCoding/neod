// The picker of a neod thing for a cell: a searched list in groups with each state, narrowed to what the column takes.
import {
	DbThingValue,
	type NotesThing,
	type NotesThingsFound,
	THING_KINDS,
} from "@neo/shared";
import { useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { useNotesApi } from "../queries";
import { ThingCard, ThingState, useThingFeed } from "../things/react";
import { chooseWords, isSelf, kindList, THING_INFO } from "../things/words";
import { arrows, type EditorProps } from "./CellEditor";
import { rawCell } from "./CellValue";
import { plainError } from "./plain-error";

/** Typing is not asked about letter by letter. */
const PAUSE_MS = 150;

/** Also the list of a live card. */
export function useFound(query: string, kinds: EditorProps["column"]["kinds"]) {
	const api = useNotesApi().things;
	const [found, setFound] = useState<NotesThingsFound | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const narrowed = kinds?.join() ?? "";
	// biome-ignore lint/correctness/useExhaustiveDependencies: the kinds by their words, not by the array
	useEffect(() => {
		let stale = false;
		const timer = setTimeout(
			() => {
				api.search({ query, ...(kinds?.length ? { kinds } : {}) }).then(
					(answer) => {
						if (stale) return;
						setFound(answer);
						setProblem(null);
					},
					(error) => {
						if (!stale) setProblem(plainError(error));
					},
				);
			},
			query ? PAUSE_MS : 0,
		);
		return () => {
			stale = true;
			clearTimeout(timer);
		};
	}, [api, query, narrowed]);
	return { found, problem };
}

/** This server first, then each kind. */
export function thingGroups(things: readonly NotesThing[]) {
	const self = things.filter(isSelf);
	return [
		...(self.length ? [{ heading: "This server", things: self }] : []),
		...THING_KINDS.map((kind) => ({
			heading: THING_INFO[kind].plural,
			things: things.filter((t) => t.kind === kind && !isSelf(t)),
		})).filter((g) => g.things.length),
	];
}

export function ThingPicker({ entry, column, save, close }: EditorProps) {
	const { feed } = useThingFeed();
	const [search, setSearch] = useState("");
	const { found, problem } = useFound(search, column.kinds);
	const value = DbThingValue.safeParse(rawCell(entry, column)).data;

	const pick = (thing: NotesThing) => {
		if (thing.name === null) return;
		feed.put(thing);
		if (save({ kind: thing.kind, id: thing.id, name: thing.name })) close();
	};

	return (
		<>
			{value ? (
				<>
					<ThingCard value={value} />
					<div className="menu-sep" />
				</>
			) : null}
			<div className="menu-h">{chooseWords(column.kinds)}</div>
			<div className="db-edit">
				<input
					aria-label="Search neod's things"
					className="control db-input"
					data-autofocus
					maxLength={200}
					onChange={(event) => setSearch(event.target.value)}
					onKeyDown={(event) => {
						if (event.key !== "ArrowDown") return;
						event.preventDefault();
						event.currentTarget
							.closest(".db-pop")
							?.querySelector<HTMLElement>('[role="option"]')
							?.focus();
					}}
					placeholder="Search"
					value={search}
				/>
			</div>
			<div
				aria-label={`${column.name} of ${entry.title}`}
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
								aria-selected={
									value?.kind === thing.kind && value.id === thing.id
								}
								className="menu-item"
								key={`${thing.kind}:${thing.id}`}
								onClick={() => pick(thing)}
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
			<div aria-live="polite">
				{problem ? (
					<p className="err db-note" role="alert">
						{problem}
					</p>
				) : null}
				{found && found.things.length === 0 ? (
					<p className="dim db-note">Nothing found.</p>
				) : null}
				{found?.hidden.length ? (
					<p className="dim t11 db-note">
						{kindList(found.hidden)} are not visible from this network.
					</p>
				) : null}
				{found?.unavailable.length ? (
					<p className="dim t11 db-note">
						{kindList(found.unavailable)} could not be read just now.
					</p>
				) : null}
			</div>
			{value ? (
				<>
					<div className="menu-sep" />
					<button
						className="menu-item"
						onClick={() => {
							if (save(undefined)) close();
						}}
						type="button"
					>
						<Icon name="x" />
						<span>Empty the cell</span>
					</button>
				</>
			) : null}
		</>
	);
}

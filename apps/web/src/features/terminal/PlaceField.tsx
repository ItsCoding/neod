import * as Popover from "@radix-ui/react-popover";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { useLayer } from "@/components/ui/layer";
import {
	type PickPlace,
	type PlaceTab,
	placeSections,
	placeTabs,
} from "./place-model";
// the chips are those of the open sessions
import "./open.css";
import "./place-field.css";

// Where a session is started: one field, closed it shows the chosen place, open it is a search over all of them. A combobox
// with its listbox: the focus stays in the search, the arrows move the choice. On the phone the panel is a sheet.

type PanelProps = {
	places: readonly PickPlace[];
	value: string | undefined;
	/** The places used before, newest first. */
	recent: readonly string[];
	phone: boolean;
	initialTab?: PlaceTab;
	onPick: (place: PickPlace) => void;
	/** A place that cannot be taken, with a way to put it right. */
	onWay: (place: PickPlace) => void;
	/** What stands under the list: what cannot be chosen yet. */
	extra?: ((tab: PlaceTab, query: string) => ReactNode) | undefined;
	/** The panel took the place of another list: Backspace or ← in the empty search go back to it. */
	onBack?: () => void;
};

type Choice =
	| { key: string; place: PickPlace }
	| { key: string; stack: string; count: number; open: boolean };

type Block = {
	key: string;
	title: string | undefined;
	choices: Choice[];
};

const takes = (choice: Choice) =>
	!("place" in choice) || !choice.place.reason || !!choice.place.way;

function Tile({ place }: { place: PickPlace }) {
	return (
		<span
			className={clsx("trm-pf-tile", `is-${place.kind}`)}
			{...colourMark(place.colour)}
		>
			<Icon name={place.icon} size="sm" />
		</span>
	);
}

export function PlacePanel({
	places,
	value,
	recent,
	phone,
	initialTab = "all",
	onPick,
	onWay,
	extra,
	onBack,
}: PanelProps) {
	const id = useId();
	const [tab, setTab] = useState<PlaceTab>(initialTab);
	const [query, setQuery] = useState("");
	const [picked, setPicked] = useState<string>();
	const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
	const field = useRef<HTMLInputElement>(null);
	const typed = query.trim();

	const blocks: Block[] = [];
	if (phone && !typed && tab === "all") {
		const used = recent.flatMap((target) => {
			const place = places.find((p) => p.id === target);
			return place && !place.reason ? [place] : [];
		});
		if (used.length)
			blocks.push({
				key: "recent",
				title: "Last used",
				choices: used
					.slice(0, 3)
					.map((place) => ({ key: `recent:${place.id}`, place })),
			});
	}
	let stacks: Choice[] = [];
	const flush = () => {
		if (stacks.length)
			blocks.push({ key: "stacks", title: "Stacks", choices: stacks });
		stacks = [];
	};
	for (const section of placeSections(places, tab, query)) {
		const all = section.places.map((place) => ({
			key: `${section.key}:${place.id}`,
			place,
		}));
		// a phone has no room for every container: a stack folds open
		if (phone && section.stack && !typed) {
			const open =
				unfolded.has(section.title) ||
				section.places.some((p) => p.id === value);
			stacks.push({
				key: `fold:${section.title}`,
				stack: section.title,
				count: section.places.length,
				open,
			});
			if (open) stacks.push(...all);
			continue;
		}
		flush();
		blocks.push({ key: section.key, title: section.title, choices: all });
	}
	flush();

	const choices = blocks.flatMap((block) => block.choices);
	const active =
		choices.find((c) => c.key === picked) ??
		choices.find((c) => "place" in c && c.place.id === value) ??
		choices.find((c) => "place" in c && !c.place.reason) ??
		choices[0];
	const optionId = (choice: Choice) => `${id}-${choice.key}`;

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new active choice is scrolled to
	useLayoutEffect(() => {
		if (active)
			document
				.getElementById(optionId(active))
				?.scrollIntoView?.({ block: "nearest" });
	}, [active?.key]);

	// a panel that opened inside another list takes the keyboard from it
	const taken = onBack !== undefined;
	useLayoutEffect(() => {
		if (taken) field.current?.focus();
	}, [taken]);

	const choose = (choice: Choice) => {
		if ("stack" in choice) {
			const next = new Set(unfolded);
			if (choice.open) next.delete(choice.stack);
			else next.add(choice.stack);
			setPicked(choice.key);
			return setUnfolded(next);
		}
		if (!choice.place.reason) return onPick(choice.place);
		if (choice.place.way) onWay(choice.place);
	};

	const onKeyDown = (event: KeyboardEvent) => {
		const at = active ? choices.indexOf(active) : -1;
		const step = (to: number) => {
			event.preventDefault();
			setPicked(choices.at(to % choices.length)?.key);
		};
		if (event.key === "ArrowDown") return step(at + 1);
		if (event.key === "ArrowUp") return step(at - 1);
		if (
			onBack &&
			!query &&
			(event.key === "ArrowLeft" || event.key === "Backspace")
		) {
			event.preventDefault();
			return onBack();
		}
		if (event.key === "Home") return step(0);
		if (event.key === "End") return step(-1);
		if (event.key === "Enter") {
			event.preventDefault();
			if (active && !event.repeat) choose(active);
		}
	};

	const list = `${id}-list`;
	const tabs = placeTabs(places);
	return (
		<div className={clsx("trm-pf", phone && "is-phone")}>
			<input
				ref={field}
				className="trm-pf-q"
				type="search"
				role="combobox"
				aria-label="Search places"
				aria-expanded="true"
				aria-autocomplete="list"
				aria-controls={list}
				aria-activedescendant={active ? optionId(active) : undefined}
				placeholder="Search places"
				value={query}
				onChange={(event) => {
					setQuery(event.target.value);
					// a search looks at everything
					setTab("all");
					setPicked(undefined);
				}}
				onKeyDown={onKeyDown}
			/>
			<div className="trm-pf-b">
				<fieldset className="trm-pf-kinds" aria-label="Kind of place">
					{tabs.map((kind) => (
						<button
							key={kind.id}
							type="button"
							className="trm-pf-kind"
							aria-pressed={tab === kind.id}
							onClick={() => {
								setTab(kind.id);
								setPicked(undefined);
								if (!phone) field.current?.focus();
							}}
						>
							{kind.label} <span>{kind.count}</span>
						</button>
					))}
				</fieldset>
				<div className="trm-pf-main">
					<div
						id={list}
						className="trm-pf-list"
						role="listbox"
						aria-label="Places"
						tabIndex={phone ? 0 : -1}
						// the sheet does not call up the keyboard by itself
						data-autofocus={phone ? "" : undefined}
						aria-activedescendant={
							phone && active ? optionId(active) : undefined
						}
						onKeyDown={phone ? onKeyDown : undefined}
					>
						{blocks.map((block) => (
							// biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox, not of form fields
							<div
								key={block.key}
								className="trm-pf-grp"
								role="group"
								aria-labelledby={`${id}-h-${block.key}`}
							>
								<div
									id={`${id}-h-${block.key}`}
									className="trm-pf-h"
									role="presentation"
								>
									{block.title}
								</div>
								{block.choices.map((choice) => (
									<button
										key={choice.key}
										type="button"
										id={optionId(choice)}
										role="option"
										tabIndex={-1}
										className={clsx("trm-pf-o", "stack" in choice && "is-fold")}
										aria-selected={choice.key === active?.key}
										aria-disabled={!takes(choice) || undefined}
										onPointerMove={() => setPicked(choice.key)}
										// a double click is one choice
										onClick={(event) => {
											if (event.detail <= 1) choose(choice);
										}}
									>
										{"stack" in choice ? (
											<>
												<span className="trm-pf-tile is-container">
													<Icon name="container" size="sm" />
												</span>
												<span className="trm-pf-t">
													<b>{choice.stack}</b>
													<small>
														{choice.count === 1
															? "1 container"
															: `${choice.count} containers`}
													</small>
													{/* an option has no expanded state of its own */}
													<span className="sr-only">
														{choice.open ? "shown below" : "folded"}
													</span>
												</span>
												<Icon
													name={choice.open ? "chevron-down" : "chevron-right"}
													size="sm"
												/>
											</>
										) : (
											<>
												<Tile place={choice.place} />
												<span className="trm-pf-t">
													<b>{choice.place.label}</b>
													<small>{choice.place.sub}</small>
													{choice.place.notes.map((note) => (
														<small key={note} className="trm-pf-w">
															{note}
														</small>
													))}
													{choice.place.reason ? (
														<small className="trm-pf-w">
															{choice.place.reason}
														</small>
													) : null}
													{choice.place.reason && choice.place.way ? (
														<small className="trm-pf-way">
															{choice.place.way.label}
														</small>
													) : null}
												</span>
												{choice.place.id === value ? (
													<span className="trm-pf-c">
														<Icon name="check" size="sm" />
														<span className="sr-only">chosen</span>
													</span>
												) : null}
											</>
										)}
									</button>
								))}
							</div>
						))}
					</div>
					{choices.length === 0 ? (
						<p className="trm-pf-none">
							{typed
								? `Nothing matches “${typed}”.`
								: "There is nothing to choose from."}
						</p>
					) : null}
					{extra?.(tab, query.trim().toLowerCase())}
				</div>
			</div>
		</div>
	);
}

export function PlaceField({
	places,
	value,
	recent,
	phone,
	onChange,
	onWay,
	extra,
	action,
	quiet,
	autoFocus,
}: Omit<PanelProps, "onPick" | "initialTab"> & {
	onChange: (id: string) => void;
	/** The button beside the field. */
	action?: ReactNode;
	/** A reason the screen says already. */
	quiet?: string | undefined;
	/** The dialog it stands in gives it the focus, in place of its first text field. */
	autoFocus?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const layer = useLayer();
	const chosen = places.find((p) => p.id === value);
	const used = recent
		.flatMap((target) => {
			const place = places.find((p) => p.id === target);
			return place && !place.reason && place.id !== value ? [place] : [];
		})
		.slice(0, 3);

	const panel = (
		<PlacePanel
			places={places}
			value={value}
			recent={recent}
			phone={phone}
			extra={extra}
			onPick={(place) => {
				setOpen(false);
				onChange(place.id);
			}}
			onWay={(place) => {
				setOpen(false);
				onWay(place);
			}}
		/>
	);
	const closed = (
		<button
			type="button"
			className="trm-pf-field"
			aria-haspopup="dialog"
			aria-expanded={open}
			data-autofocus={autoFocus ? "" : undefined}
			onClick={phone ? () => setOpen(true) : undefined}
		>
			{chosen ? <Tile place={chosen} /> : null}
			<span className="trm-pf-t">
				<span className="sr-only">Where:</span>{" "}
				<b>{chosen?.label ?? "Choose a place"}</b>
				{chosen ? <small>{chosen.sub}</small> : null}
			</span>
			<Icon name="chevron-down" size="sm" />
		</button>
	);

	return (
		<div className="trm-pf-wrap">
			<div className="trm-pf-row">
				{phone ? (
					<>
						{closed}
						<Dialog
							open={open}
							onOpenChange={setOpen}
							title="Where?"
							icon="terminal"
							phone="sheet"
						>
							{panel}
						</Dialog>
					</>
				) : (
					<Popover.Root open={open} onOpenChange={setOpen}>
						<Popover.Trigger asChild>{closed}</Popover.Trigger>
						<Popover.Portal container={layer.container}>
							<Popover.Content
								className="menu rx trm-pf-pop"
								align="start"
								sideOffset={6}
								collisionPadding={8}
								aria-label="Choose where"
								{...(layer.boundary
									? { collisionBoundary: layer.boundary }
									: {})}
							>
								{panel}
							</Popover.Content>
						</Popover.Portal>
					</Popover.Root>
				)}
				{action}
			</div>
			{chosen?.reason && chosen.reason !== quiet ? (
				<p className="trm-pf-note">
					{chosen.reason}
					{chosen.way ? (
						<button
							type="button"
							className="btn btn-sm"
							onClick={() => onWay(chosen)}
						>
							{chosen.way.label}
						</button>
					) : null}
				</p>
			) : null}
			{chosen?.notes.map((note) => (
				<p key={note} className="trm-pf-note">
					{note}
				</p>
			))}
			{used.length ? (
				<fieldset className="trm-pf-used" aria-label="Last used">
					<span aria-hidden="true">Last used</span>
					{used.map((place) => (
						<button
							key={place.id}
							type="button"
							className="trm-chip"
							onClick={() => onChange(place.id)}
							{...colourMark(place.colour)}
						>
							<Icon name={place.icon} size="xs" />
							{place.label}
						</button>
					))}
				</fieldset>
			) : null}
		</div>
	);
}

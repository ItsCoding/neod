import {
	type KeyboardEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { useToast } from "@/components/ui/toast";
import { PlacePanel } from "./PlaceField";
import { PICKER_SEARCH_FROM, type PickerRow, pickerRows } from "./picker-rows";
import { toPlaces } from "./place-model";
import { useTerminalSettings } from "./queries";
import type { Starter } from "./useNewSession";
import "./start.css";

const usable = (row: PickerRow) =>
	!row.reason || (row.kind === "target" && row.openMachine === true);

/**
 * Where to start a session: a list driven by the keyboard, with a search when it is long. A greyed row says why on itself; a
 * stopped machine's row opens Machines.
 */
export function TargetPicker({
	starter,
	plus,
	notice,
	onDone,
}: {
	starter: Starter;
	plus: { target: string; from: "tab" | "last"; label: string };
	/** Why "+" started nothing, when it opened this and no row says so. */
	notice?: string | undefined;
	onDone: () => void;
}) {
	const id = useId();
	const toast = useToast();
	const { settings } = useTerminalSettings();
	// the containers are many: they open the panel of the place field
	const [view, setView] = useState<"main" | "containers">("main");
	const [query, setQuery] = useState("");
	const [picked, setPicked] = useState<string>();
	const focus = useRef<HTMLElement>(null);
	const input = {
		targets: starter.targets ?? [],
		quickStarts: settings.templates,
		plus,
		blockedOf: starter.blockedOf,
	};
	const rows = pickerRows({ ...input, query });
	const search =
		pickerRows({ ...input, query: "" }).length > PICKER_SEARCH_FROM;
	const choices = rows.filter(usable);
	const active =
		choices.find((row) => row.key === picked) ??
		// the first target that can be used, so a greyed first row is not what Enter takes
		choices.find((row) => row.kind === "target" && !row.reason) ??
		choices[0];
	const optionId = (row: PickerRow) => `${id}-${row.key}`;

	// biome-ignore lint/correctness/useExhaustiveDependencies: the field or the list takes the keyboard when they appear
	useLayoutEffect(() => {
		focus.current?.focus();
	}, [search, view]);
	useLayoutEffect(() => {
		if (active)
			document
				.getElementById(`${id}-${active.key}`)
				?.scrollIntoView?.({ block: "nearest" });
	}, [active, id]);

	const show = (next: "main" | "containers") => {
		setView(next);
		setQuery("");
		setPicked(undefined);
	};

	const said = (started: ReturnType<Starter["start"]>) =>
		void started.then((result) => {
			if (result.kind === "blocked")
				toast(result.reason, { kind: "warn", sub: "No session was started." });
		});

	const choose = (row: PickerRow) => {
		if (!usable(row)) return;
		if (row.kind === "containers") return show("containers");
		onDone();
		if (row.kind === "start") return starter.open("/terminal/sessions");
		if (row.kind === "options") return starter.open("/terminal/new");
		if (row.kind === "target" && row.reason)
			return starter.open(`/machines/${encodeURIComponent(row.target)}`);
		if (row.kind === "quick") said(starter.runQuickStart(row.quick));
		else if (row.kind === "target") said(starter.start(row.target));
	};

	const onKeyDown = (event: KeyboardEvent) => {
		const at = active ? choices.indexOf(active) : -1;
		const step = (to: number) => {
			event.preventDefault();
			setPicked(choices.at(to % choices.length)?.key);
		};
		if (event.key === "ArrowDown") return step(at + 1);
		if (event.key === "ArrowUp") return step(at - 1);
		if (event.key === "Home" && !query) return step(0);
		if (event.key === "End" && !query) return step(-1);
		if (event.key === "Enter") {
			event.preventDefault();
			if (active && !event.repeat) choose(active);
			return;
		}
		if (event.key === "ArrowRight" && active?.kind === "containers") {
			event.preventDefault();
			show("containers");
		}
	};

	const list = `${id}-list`;
	if (view === "containers")
		return (
			<div className="trm-pick">
				<button
					type="button"
					className="trm-pick-i"
					onClick={() => show("main")}
				>
					<Icon name="chevron-left" size="sm" />
					<span className="trm-pick-t">
						<b>Back</b>
					</span>
				</button>
				<PlacePanel
					places={toPlaces(starter.targets ?? [], {
						reasonOf: (target) => starter.blockedOf(target.id),
					})}
					value={undefined}
					recent={[]}
					phone={false}
					initialTab="container"
					onBack={() => show("main")}
					onPick={(place) => {
						onDone();
						said(starter.start(place.id));
					}}
					onWay={(place) => {
						if (!place.way) return;
						onDone();
						starter.open(place.way.href);
					}}
				/>
				<p className="trm-pick-note">
					A session keeps running when you close its tab.
				</p>
			</div>
		);
	return (
		<div className="trm-pick">
			{notice ? (
				<p className="trm-pick-note" role="status">
					{notice}
				</p>
			) : null}
			{search ? (
				<input
					ref={focus as React.RefObject<HTMLInputElement>}
					className="trm-pick-q"
					type="search"
					role="combobox"
					aria-label="Search targets"
					aria-expanded="true"
					aria-controls={list}
					aria-activedescendant={active ? optionId(active) : undefined}
					placeholder="Search targets…"
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setPicked(undefined);
					}}
					onKeyDown={onKeyDown}
				/>
			) : null}
			<div
				ref={search ? undefined : (focus as React.RefObject<HTMLDivElement>)}
				id={list}
				className="trm-pick-l"
				role="listbox"
				aria-label="Where to start a session"
				aria-activedescendant={!search && active ? optionId(active) : undefined}
				tabIndex={search ? -1 : 0}
				onKeyDown={search ? undefined : onKeyDown}
			>
				{rows.map((row) => (
					<div key={row.key} role="presentation">
						{row.heading ? (
							<div className="trm-pick-h" role="presentation">
								{row.heading}
							</div>
						) : null}
						<button
							type="button"
							id={optionId(row)}
							role="option"
							tabIndex={-1}
							aria-selected={row.key === active?.key}
							aria-disabled={!usable(row) || undefined}
							className="trm-pick-i"
							onPointerMove={() => {
								if (usable(row)) setPicked(row.key);
							}}
							// a double click is one choice
							onClick={(event) => {
								if (event.detail <= 1) choose(row);
							}}
							{...colourMark(row.kind === "target" ? row.colour : undefined)}
						>
							<Icon name={row.icon} size="sm" />
							<span className="trm-pick-t">
								<b>{row.label}</b>
								{row.sub ? <small>{row.sub}</small> : null}
								{row.warning ? (
									<small className="trm-pick-w">{row.warning}</small>
								) : null}
								{row.reason ? (
									<small className="trm-pick-w">{row.reason}</small>
								) : null}
							</span>
							{row.mark ? <span className="trm-pick-m">{row.mark}</span> : null}
							{row.kind === "containers" ? (
								<Icon name="chevron-right" size="sm" />
							) : null}
						</button>
					</div>
				))}
				{rows.length === 0 ? (
					<p className="trm-pick-note">Nothing matches “{query.trim()}”.</p>
				) : null}
			</div>
			<p className="trm-pick-note">
				A session keeps running when you close its tab.
			</p>
		</div>
	);
}

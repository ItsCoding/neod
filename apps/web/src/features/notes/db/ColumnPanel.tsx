// What the popup of a column's header shows: its actions, its new name, the list of types or its choices. When another
// device takes the column away, or the connection is lost, it says so and keeps what was typed.
import {
	type DbColumn,
	type DbCommand,
	THING_KINDS,
	type ThingKind,
} from "@neo/shared";
import {
	type KeyboardEvent,
	type MutableRefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { THING_INFO } from "../things/words";
import { ChoicesPanel } from "./ChoicesPanel";
import { isShownType, OFFERED_TYPES, sumChoices, typeInfo } from "./model";
import { NotSaved, Refused } from "./Refused";
import { type Leave, useTypedName } from "./typed-name";

export type ColumnMode =
	"menu" | "rename" | "types" | "choices" | "kinds" | "sums";

export type ColumnActions = {
	change(commands: DbCommand[]): boolean;
	/** One place to the left or right. */
	move(step: -1 | 1): void;
	/** Wider or narrower by one step. */
	resize(step: -1 | 1): void;
	hide(): void;
	remove(): void;
	changeType(type: string): void;
	close(): void;
	sort(): void;
	filter(): void;
	/** What stands below the column; "none" for nothing. */
	sum(fn: string): void;
};

/** Arrow keys walk through the items; Tab works as usual. */
function walk(event: KeyboardEvent<HTMLDivElement>) {
	const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
	if (!step || (event.target as Element).matches("input")) return;
	event.preventDefault();
	const all = [
		...event.currentTarget.querySelectorAll<HTMLElement>(".menu-item"),
	];
	const at = all.indexOf(document.activeElement as HTMLElement);
	all[(at + step + all.length) % all.length]?.focus();
}

function Item({
	icon,
	label,
	onClick,
	right,
	danger,
	disabled,
	first,
}: {
	icon: IconName;
	label: string;
	onClick(): void;
	right?: string;
	danger?: boolean;
	/** Stays in reach of the keyboard, so that the focus is not lost at the end of a row. */
	disabled?: boolean;
	first?: boolean;
}) {
	return (
		<button
			aria-disabled={disabled || undefined}
			className={danger ? "menu-item is-danger" : "menu-item"}
			data-autofocus={first || undefined}
			onClick={() => {
				if (!disabled) onClick();
			}}
			type="button"
		>
			<Icon name={icon} />
			<span>{label}</span>
			{right ? (
				<span aria-hidden="true" className="menu-r">
					{right}
				</span>
			) : null}
		</button>
	);
}

export function ColumnPanel({
	column,
	isTitle,
	initial,
	gone,
	offline,
	place,
	canLeft,
	canRight,
	said,
	leave,
	databaseId,
	sum,
	follows,
	actions,
}: {
	/** For a status column: what it can follow, and what it follows now. */
	follows?: { label: string; from: string[]; current: boolean }[];
	/** What stands below it now. */
	sum: string;
	/** As it was last seen. */
	column: DbColumn;
	isTitle: boolean;
	initial: ColumnMode;
	/** What happened to the column, if another device took it away. */
	gone: string | null;
	offline: boolean;
	place: { at: number; of: number };
	canLeft: boolean;
	canRight: boolean;
	/** Told to a screen reader after a move or a new width. */
	said: string;
	leave: MutableRefObject<Leave | null>;
	databaseId: string;
	actions: ColumnActions;
}) {
	const [mode, setMode] = useState<ColumnMode>(initial);
	const root = useRef<HTMLDivElement>(null);
	const blocked = gone !== null || offline;
	const notice =
		gone ??
		(offline
			? "You are offline. Nothing can be changed until the connection is back."
			: null);

	useEffect(() => {
		if (mode === initial) return;
		const first = root.current?.querySelector<HTMLElement>("[data-autofocus]");
		first?.focus();
		if (first instanceof HTMLInputElement) first.select();
	}, [mode, initial]);

	const name = useTypedName({
		keptKey: `name:${databaseId}:column:${column.id}`,
		saved: column.name,
		of: {
			databaseId,
			what: `the name of the column “${column.name}”`,
			column: column.id,
		},
		blocked,
		gone: gone !== null,
		save: (to) =>
			actions.change([{ op: "column.rename", column: column.id, name: to }]),
	});
	// The list of choices says itself what is to be saved on leaving.
	if (mode !== "choices")
		leave.current =
			mode === "rename"
				? Object.assign(() => name.leave(), { discard: name.discard })
				: null;
	const submit = () => {
		if (name.submit()) actions.close();
	};

	const editable = !isTitle && isShownType(column.type);
	const status = column.type === "status";
	const kinds: readonly ThingKind[] = column.kinds?.length
		? column.kinds
		: THING_KINDS;
	/** One kind in or out; at least one stays, and all of them is written as no narrowing. */
	const toggleKind = (kind: ThingKind) => {
		const next = THING_KINDS.filter((k) =>
			k === kind ? !kinds.includes(k) : kinds.includes(k),
		);
		if (!next.length) return;
		const { kinds: _, ...rest } = column;
		actions.change([
			{
				op: "column.change",
				column: column.id,
				def:
					next.length === THING_KINDS.length ? rest : { ...rest, kinds: next },
			},
		]);
	};
	const choices = column.type === "choice" || column.type === "choices";

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: arrow keys between the buttons inside
		<div onKeyDown={walk} ref={root}>
			{notice ? (
				<p className="err db-note" role="alert">
					{notice}
				</p>
			) : null}
			{/* A phone has no Escape, and what was typed keeps a tap beside the sheet from closing it. */}
			{notice && mode === "rename" ? (
				<Item icon="x" label="Close" onClick={actions.close} />
			) : null}
			{mode === "rename" ? (
				<>
					<div className="menu-h">Rename “{column.name}”</div>
					<div className="db-edit">
						<div className="db-edit-row">
							<input
								aria-label="Name of the column"
								className="control db-input"
								data-autofocus
								onChange={(event) => name.type(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" || event.nativeEvent.isComposing)
										return;
									event.preventDefault();
									submit();
								}}
								value={name.draft}
							/>
							<Button
								disabled={blocked}
								onClick={submit}
								size="sm"
								variant="primary"
							>
								Save
							</Button>
						</div>
						{name.problem ? (
							<Refused
								onDiscard={() => {
									name.discard();
									actions.close();
								}}
								problem={name.problem}
							/>
						) : name.found ? (
							<NotSaved
								now={name.now}
								onDiscard={() => {
									name.discard();
									actions.close();
								}}
							/>
						) : null}
					</div>
				</>
			) : mode === "choices" ? (
				<ChoicesPanel
					blocked={blocked}
					change={actions.change}
					column={column}
					databaseId={databaseId}
					leave={leave}
					onDone={actions.close}
				/>
			) : blocked ? (
				<Item first icon="x" label="Close" onClick={actions.close} />
			) : mode === "sums" ? (
				<>
					<div className="menu-h">Show below the column</div>
					{[{ fn: "none", label: "Nothing" }, ...sumChoices(column.type)].map(
						({ fn, label }) => (
							<button
								aria-current={fn === sum || undefined}
								className="menu-item"
								data-autofocus={fn === sum || undefined}
								key={fn}
								onClick={() => actions.sum(fn)}
								type="button"
							>
								<span>{label}</span>
								{fn === sum ? (
									<span className="menu-check">
										<Icon name="check" size="sm" />
									</span>
								) : null}
							</button>
						),
					)}
				</>
			) : mode === "kinds" ? (
				<>
					<div className="menu-h">What “{column.name}” can hold</div>
					{THING_KINDS.map((kind, i) => (
						<button
							aria-pressed={kinds.includes(kind)}
							className="menu-item"
							data-autofocus={i === 0 || undefined}
							key={kind}
							onClick={() => toggleKind(kind)}
							type="button"
						>
							<Icon name={THING_INFO[kind].icon} />
							<span>{THING_INFO[kind].plural}</span>
							{kinds.includes(kind) ? (
								<span className="menu-check">
									<Icon name="check" size="sm" />
								</span>
							) : null}
						</button>
					))}
					<p className="dim t11 db-note">
						What is in a cell already stays there.
					</p>
				</>
			) : mode === "types" ? (
				<>
					<div className="menu-h">Change the type of “{column.name}”</div>
					{OFFERED_TYPES.map((type) => (
						<button
							aria-current={type === column.type || undefined}
							className="menu-item"
							data-autofocus={type === column.type || undefined}
							key={type}
							onClick={() => actions.changeType(type)}
							type="button"
						>
							<Icon name={typeInfo(type).icon} />
							<span>{typeInfo(type).label}</span>
							{type === column.type ? (
								<span className="menu-check">
									<Icon name="check" size="sm" />
								</span>
							) : null}
						</button>
					))}
					<p className="dim t11 db-note">What would be lost is shown first.</p>
				</>
			) : (
				<>
					<div className="menu-h">{column.name}</div>
					<Item
						first
						icon="edit"
						label="Rename"
						onClick={() => setMode("rename")}
					/>
					{editable ? (
						<Item
							icon={typeInfo(column.type).icon}
							label="Change type"
							onClick={() => setMode("types")}
							right="›"
						/>
					) : null}
					{column.type === "thing" ? (
						<Item
							icon="at"
							label="What it can hold"
							onClick={() => setMode("kinds")}
							right="›"
						/>
					) : null}
					{status && follows ? (
						<>
							<div className="menu-h">Read only. It comes from neod.</div>
							<div className="menu-h">Shows the status of</div>
							{follows.map((choice) => (
								<button
									aria-current={choice.current || undefined}
									className="menu-item"
									key={choice.from.join()}
									onClick={() => {
										actions.change([
											{
												op: "column.change",
												column: column.id,
												def: { ...column, from: choice.from },
											},
										]);
										actions.close();
									}}
									type="button"
								>
									<span>{choice.label}</span>
									{choice.current ? (
										<span className="menu-check">
											<Icon name="check" size="sm" />
										</span>
									) : null}
								</button>
							))}
							<div className="menu-sep" />
						</>
					) : null}
					{choices ? (
						<Item
							icon="tag"
							label="Edit choices and colours"
							onClick={() => setMode("choices")}
						/>
					) : null}
					{status ? null : (
						<>
							<Item
								icon="arrows-up-down"
								label="Sort first to last"
								onClick={actions.sort}
							/>
							<Item
								icon="filter"
								label="Filter by this column"
								onClick={actions.filter}
							/>
							<Item
								icon="list"
								label="Below the column"
								onClick={() => setMode("sums")}
								right="›"
							/>
						</>
					)}
					{isTitle ? null : (
						<>
							<Item
								disabled={!canLeft}
								icon="arrow-left"
								label="Move left"
								onClick={() => actions.move(-1)}
							/>
							<Item
								disabled={!canRight}
								icon="arrow-right"
								label="Move right"
								onClick={() => actions.move(1)}
							/>
						</>
					)}
					<Item icon="plus" label="Wider" onClick={() => actions.resize(1)} />
					<Item
						icon="minus"
						label="Narrower"
						onClick={() => actions.resize(-1)}
					/>
					{isTitle ? null : (
						<>
							<Item
								icon="eye-off"
								label="Hide in this view"
								onClick={actions.hide}
							/>
							<div className="menu-sep" />
							<Item
								danger
								icon="trash"
								label="Delete column"
								onClick={actions.remove}
							/>
						</>
					)}
					<p className="sr-only" role="status">
						{said}
					</p>
					<p className="sr-only">
						Column {place.at} of {place.of}
					</p>
				</>
			)}
		</div>
	);
}

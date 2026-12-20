import { FLOW_RANGES } from "@neo/shared";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import {
	activeCount,
	cleared,
	type Direction,
	type Filters,
	RANGE_DETAIL,
	RANGE_LABEL,
	SCOPE_CHIPS,
} from "./filters";
import { Group } from "./Group";
import { OWNER_GROUPS, ownerKindOf } from "./owners";
import type { OwnerChoice } from "./queries";

type Props = {
	filters: Filters;
	onChange: (patch: Partial<Filters>) => void;
	owners: OwnerChoice[];
	/** How many flows the current filters match. */
	flows: number;
	phone: boolean;
};

const DIRECTIONS: [Direction, ReactNode, string?][] = [
	[
		"out",
		<>
			<span className="o">↑</span> Out
		</>,
		"Out: our machines contact them",
	],
	[
		"in",
		<>
			<span className="n">↓</span> In
		</>,
		"In: they contact us",
	],
	["both", "Both"],
];

function DirectionSeg({
	filters,
	onChange,
}: Pick<Props, "filters" | "onChange">) {
	return (
		<Group className="seg" label="Direction">
			{DIRECTIONS.map(([value, label, title]) => (
				<button
					key={value}
					type="button"
					aria-pressed={filters.dir === value}
					title={title}
					onClick={() => onChange({ dir: value })}
				>
					{label}
				</button>
			))}
		</Group>
	);
}

function ScopeSeg({ filters, onChange }: Pick<Props, "filters" | "onChange">) {
	const toggle = (scope: (typeof SCOPE_CHIPS)[number][0]) => {
		const on = filters.scopes.includes(scope);
		// the last chip stays on: no scope at all would be an empty page
		if (on && filters.scopes.length === 1) return;
		onChange({
			scopes: on
				? filters.scopes.filter((s) => s !== scope)
				: SCOPE_CHIPS.map(([s]) => s).filter(
						(s) => s === scope || filters.scopes.includes(s),
					),
		});
	};
	return (
		<Group className="seg nf-scopes" label="Scope">
			{SCOPE_CHIPS.map(([scope, label]) => (
				<button
					key={scope}
					type="button"
					aria-pressed={filters.scopes.includes(scope)}
					onClick={() => toggle(scope)}
				>
					{label}
				</button>
			))}
		</Group>
	);
}

function RangeSeg({ filters, onChange }: Pick<Props, "filters" | "onChange">) {
	return (
		<Group className="seg nf-range" label="History">
			{FLOW_RANGES.map((range) => (
				<button
					key={range}
					type="button"
					aria-pressed={filters.range === range}
					onClick={() => onChange({ range })}
				>
					{RANGE_LABEL[range]}
				</button>
			))}
		</Group>
	);
}

/** The search box. What is typed shows at once; the URL and the query follow a moment later. */
function SearchBox({
	value,
	onCommit,
	id,
	placeholder,
}: {
	value: string;
	onCommit: (q: string) => void;
	id: string;
	placeholder: string;
}) {
	const [text, setText] = useState(value);
	const typed = useRef(false);
	// a change from outside (Clear filters, a click in the diagram) replaces the text
	useEffect(() => {
		if (!typed.current) setText(value);
		typed.current = false;
	}, [value]);
	useEffect(() => {
		if (text === value) return;
		const timer = setTimeout(() => {
			typed.current = true;
			onCommit(text);
		}, 250);
		return () => clearTimeout(timer);
	}, [text, value, onCommit]);
	return (
		<label className="nf-search">
			<Icon name="search" />
			<input
				id={id}
				type="search"
				placeholder={placeholder}
				value={text}
				autoComplete="off"
				aria-label="Search flows"
				onChange={(e) => setText(e.target.value)}
			/>
			{text ? (
				<button
					type="button"
					className="x"
					aria-label="Clear search"
					onClick={() => {
						typed.current = false;
						setText("");
						onCommit("");
					}}
				>
					<Icon name="x-circle" />
				</button>
			) : null}
		</label>
	);
}

function ownersLabel(selected: string[], choices: OwnerChoice[]): string {
	if (selected.length === 0) return "All owners";
	const name = (key: string) =>
		choices.find((c) => c.owner === key)?.label ??
		key.slice(key.indexOf(":") + 1);
	return selected.length <= 2
		? selected.map(name).join(", ")
		: `${selected.slice(0, 2).map(name).join(", ")} +${selected.length - 2}`;
}

function OwnerList({
	selected,
	choices,
	onToggle,
	checkboxes,
}: {
	selected: string[];
	choices: OwnerChoice[];
	onToggle: (owner: string) => void;
	checkboxes: "pop" | "sheet";
}) {
	// a selected owner that has no traffic in this range stays listed, so it can be unselected
	const known = new Set(choices.map((c) => c.owner));
	const all = [
		...choices,
		...selected
			.filter((o) => !known.has(o))
			.map((owner) => ({
				owner,
				label: owner.slice(owner.indexOf(":") + 1),
				bytes: 0,
			})),
	];
	return (
		<>
			{OWNER_GROUPS.map(([kind, title]) => {
				const members = all.filter((c) => ownerKindOf(c.owner) === kind);
				if (members.length === 0) return null;
				return (
					<Group key={kind} label={title} className="grpwrap">
						{checkboxes === "pop" ? (
							<div className="mh">
								<span>{title}</span>
							</div>
						) : (
							<div className="grp">{title}</div>
						)}
						{members.map((c) => (
							<label key={c.owner}>
								<input
									type="checkbox"
									checked={selected.includes(c.owner)}
									onChange={() => onToggle(c.owner)}
								/>
								{checkboxes === "pop" ? c.label : <span>{c.label}</span>}
							</label>
						))}
					</Group>
				);
			})}
		</>
	);
}

function OwnerPicker({
	filters,
	onChange,
	owners,
}: Pick<Props, "filters" | "onChange" | "owners">) {
	const [open, setOpen] = useState(false);
	const popId = useId();
	const toggle = (owner: string) =>
		onChange({
			owners: filters.owners.includes(owner)
				? filters.owners.filter((o) => o !== owner)
				: [...filters.owners, owner],
		});
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open]);
	return (
		<div className="nf-fl">
			<button
				type="button"
				className={`nf-fbtn${filters.owners.length ? " has" : ""}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? popId : undefined}
				onClick={() => setOpen((v) => !v)}
			>
				<Icon name="layers" />
				<span className="t">{ownersLabel(filters.owners, owners)}</span>
				<Icon name="chevron-down" size="xs" />
			</button>
			{open ? (
				<>
					{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: a click outside closes the picker; Escape does it for the keyboard */}
					<div className="nf-catch" onClick={() => setOpen(false)} />
					<div
						className="nf-pop"
						id={popId}
						role="dialog"
						aria-label="Choose owners"
					>
						<div className="mh">
							<span>Owners</span>
							<span>
								<button type="button" onClick={() => onChange({ owners: [] })}>
									All
								</button>
							</span>
						</div>
						<OwnerList
							selected={filters.owners}
							choices={owners}
							onToggle={toggle}
							checkboxes="pop"
						/>
					</div>
				</>
			) : null}
		</div>
	);
}

/** The line under the filters: what the range shows, how many flows match, and the way back to no filters. */
function FilterNote({
	filters,
	onChange,
	flows,
	phone,
}: Omit<Props, "owners">) {
	const dirty = activeCount(filters) > 0;
	const clear = (
		<button
			type="button"
			className="nf-link"
			onClick={() => onChange(cleared(filters))}
		>
			Clear filters
		</button>
	);
	// a click on a group of the traffic map: the network organisation or the country, shown here with the way to remove it
	const network = filters.org || filters.country;
	const networkChip = network ? (
		<button
			type="button"
			className="nf-link"
			aria-label={`Remove the filter: network ${network}`}
			onClick={() => onChange({ org: "", country: "" })}
		>
			Network: {network} ×
		</button>
	) : null;
	if (phone)
		return dirty ? (
			<div className="nf-fnote">
				<span>{flows} flows</span>
				{networkChip}
				{clear}
			</div>
		) : (
			<div className="nf-fnote" />
		);
	return (
		<div className="nf-fnote">
			<span>{RANGE_DETAIL[filters.range]}</span>
			{networkChip}
			{dirty ? clear : null}
			<span className="grow" />
			<span className="nf-mono">{flows} flows</span>
		</div>
	);
}

function PhoneSheet({
	filters,
	onChange,
	owners,
	flows,
	onClose,
}: Props & { onClose: () => void }) {
	const n = activeCount(filters);
	const toggle = (owner: string) =>
		onChange({
			owners: filters.owners.includes(owner)
				? filters.owners.filter((o) => o !== owner)
				: [...filters.owners, owner],
		});
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Filters"
			size="md"
			phone="sheet"
			footer={
				<>
					<Button disabled={n === 0} onClick={() => onChange(cleared(filters))}>
						Clear filters
					</Button>
					<Button variant="primary" onClick={onClose}>
						Show {flows} flows
					</Button>
				</>
			}
		>
			<div className="nf-sheet-form">
				<div className="fld">
					<span className="lb">Search</span>
					<SearchBox
						id="nf-sq"
						value={filters.q}
						onCommit={(q) => onChange({ q })}
						placeholder="Host, IP, owner, port"
					/>
				</div>
				<div className="fld">
					<span className="lb">Direction</span>
					<DirectionSeg filters={filters} onChange={onChange} />
				</div>
				<div className="fld">
					<span className="lb">Scope</span>
					<ScopeSeg filters={filters} onChange={onChange} />
				</div>
				<div className="fld">
					<span className="lb">
						Owners
						<button
							type="button"
							className="nf-link"
							onClick={() => onChange({ owners: [] })}
						>
							All
						</button>
					</span>
					<div className="own">
						<OwnerList
							selected={filters.owners}
							choices={owners}
							onToggle={toggle}
							checkboxes="sheet"
						/>
					</div>
				</div>
			</div>
		</Dialog>
	);
}

/** The sticky filter bar; on a phone one compact row (Filters and the history) with the rest in a bottom sheet. */
export function FilterBar(props: Props) {
	const { filters, onChange, phone } = props;
	const [sheet, setSheet] = useState(false);
	const n = activeCount(filters);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div search landmark; the <search> element is not in the React typings yet
		<div className="nf-filters" role="search" aria-label="Network filters">
			{phone ? (
				<div className="nf-frow">
					<button
						type="button"
						className={`nf-fbtn${n ? " has" : ""}`}
						aria-haspopup="dialog"
						onClick={() => setSheet(true)}
					>
						<Icon name="sliders" />
						<span className="t">Filters</span>
						{n ? <span className="cnt">{n}</span> : null}
					</button>
					<RangeSeg filters={filters} onChange={onChange} />
				</div>
			) : (
				<div className="nf-frow">
					<OwnerPicker
						filters={filters}
						onChange={onChange}
						owners={props.owners}
					/>
					<DirectionSeg filters={filters} onChange={onChange} />
					<ScopeSeg filters={filters} onChange={onChange} />
					<SearchBox
						id="nf-q"
						value={filters.q}
						onCommit={(q) => onChange({ q })}
						placeholder="Search host, IP, owner, port"
					/>
					<RangeSeg filters={filters} onChange={onChange} />
				</div>
			)}
			<FilterNote {...props} />
			{phone && sheet ? (
				<PhoneSheet {...props} onClose={() => setSheet(false)} />
			) : null}
		</div>
	);
}

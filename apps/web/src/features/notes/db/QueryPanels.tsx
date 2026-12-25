// The popups of a filter, an order and a row's place, and the chips that say what a view shows. Filtering and sorting happen
// on the server; here only what is asked for is put together.
import {
	type DbCondition,
	type DbFilter,
	type DbSchema,
	type DbSort,
	sameJson,
	TITLE_COLUMN,
} from "@neo/shared";
import {
	type MutableRefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { newDbId } from "./ids";
import { useUnsaved } from "./kept";
import {
	conditionLabel,
	isComplete,
	type Operator,
	operatorsFor,
	parseNumberInput,
	sortLabel,
	typeInfo,
} from "./model";
import { addSort, columnByRef, pickSort } from "./query";
import { useSayUnsaved } from "./say-unsaved";
import type { Leave } from "./typed-name";

const columnsOf = (schema: DbSchema) => [
	{ id: TITLE_COLUMN, name: schema.titleName, type: "text" },
	// A status is neod's, not the entry's: there is nothing to filter or sort it by.
	...schema.columns.filter((c) => c.type !== "status"),
];

const iconOf = (column: { id: string; type: string }): IconName =>
	column.id === TITLE_COLUMN ? "type" : typeInfo(column.type).icon;

// --- filter ------------------------------------------------------------------------------------------------------------

type Row = DbCondition & { key: string };
type Draft = { match: "all" | "any"; rows: Row[] };

const draftOf = (filter: DbFilter | undefined): Draft => ({
	match: filter?.match ?? "all",
	rows: (filter?.conditions ?? []).map((c) => ({ ...c, key: newDbId() })),
});

/** What is saved: nothing at all without a condition. */
const filterOf = ({ match, rows }: Draft): DbFilter | undefined =>
	rows.length
		? { match, conditions: rows.map(({ key: _, ...condition }) => condition) }
		: undefined;

function newCondition(
	schema: DbSchema,
	ref: string,
	op?: string,
): { column: string; op: string; value?: unknown } {
	const column = columnByRef(schema, ref);
	const operators = operatorsFor(column?.type ?? "text");
	const operator = (operators.find((o) => o.op === op) ??
		operators[0]) as Operator;
	const value =
		operator.needs === "yesno"
			? true
			: operator.needs === "part"
				? "reminder"
				: operator.needs === "option"
					? column?.options?.[0]?.id
					: undefined;
	return {
		column: ref,
		op: operator.op,
		...(value === undefined ? {} : { value }),
	};
}

export function FilterPanel({
	schema,
	filter,
	start,
	blocked,
	change,
	leave,
}: {
	schema: DbSchema;
	filter: DbFilter | undefined;
	/** A column to begin a condition with, from its header. */
	start?: string;
	blocked: string | null;
	change(filter: DbFilter | undefined): void;
	/** Set here: saves what was typed when the popup is left. */
	leave: MutableRefObject<Leave | null>;
}) {
	const say = useSayUnsaved();
	const [draft, setDraft] = useState(() => draftOf(filter));
	/** A value being typed and not saved yet. */
	const [typing, setTyping] = useState<{ key: string; text: string } | null>(
		null,
	);
	const [other, setOther] = useState(false);
	const sent = useRef(filter);

	// The later one wins, as a whole: what another device saved is taken over, unless something is being typed here.
	useEffect(() => {
		if (sameJson(filter ?? null, sent.current ?? null)) return;
		sent.current = filter;
		if (typing) setOther(true);
		else setDraft(draftOf(filter));
	}, [filter, typing]);

	const save = (next: Draft) => {
		setDraft(next);
		if (!blocked) setTyping(null);
		setOther(false);
		const made = filterOf(next);
		if (blocked || sameJson(made ?? null, sent.current ?? null)) return;
		sent.current = made;
		change(made);
	};
	const replace = (row: Row) =>
		save({
			...draft,
			rows: draft.rows.map((r) => (r.key === row.key ? row : r)),
		});

	/** The draft with what is being typed in it. */
	const typed = (): Draft => {
		if (!typing) return draft;
		return {
			...draft,
			rows: draft.rows.map((row) => {
				if (row.key !== typing.key) return row;
				const column = columnByRef(schema, row.column);
				const needs = operatorsFor(column?.type ?? "text").find(
					(o) => o.op === row.op,
				)?.needs;
				const { value: _, ...rest } = row;
				if (needs === "number") {
					const number = parseNumberInput(typing.text);
					return number.ok && number.value !== undefined
						? { ...rest, value: number.value }
						: rest;
				}
				return typing.text ? { ...rest, value: typing.text } : rest;
			}),
		};
	};
	/** What is in the field was handed on, or said to be lost. */
	const done = useRef(false);
	const commit = () => {
		// What cannot be saved stays in its field.
		if (typing && !blocked) save(typed());
	};
	// Left for good: what was typed counts, and a condition that compares with nothing is not kept.
	leave.current = () => {
		const next = typed();
		const rows = next.rows.filter((row) => isComplete(schema, row));
		if (blocked) return;
		done.current = true;
		if (typing || rows.length !== next.rows.length) save({ ...next, rows });
	};

	const add = (ref: string) =>
		save({
			...typed(),
			rows: [...typed().rows, { ...newCondition(schema, ref), key: newDbId() }],
		});

	const unsaved = () =>
		typing !== null &&
		typing.text !==
			String(draft.rows.find((r) => r.key === typing.key)?.value ?? "");
	useUnsaved(unsaved);
	/** A value still in its field when the panel goes, as when the page is left. */
	const latest = useRef(() => {});
	latest.current = () => {
		if (done.current || !typing || !unsaved()) return;
		if (blocked)
			say.lost("the filter value", "It could not be saved.", typing.text);
		else save(typed());
	};
	useLayoutEffect(() => () => latest.current(), []);

	// Once, for "Filter by this column".
	const begun = useRef(false);
	useEffect(() => {
		if (!start || begun.current) return;
		begun.current = true;
		if (!draft.rows.some((r) => r.column === start)) add(start);
	});

	const value = (row: Row, operator: Operator) => {
		const column = columnByRef(schema, row.column);
		if (operator.needs === "nothing") return null;
		if (operator.needs === "part")
			return (
				<select
					aria-label="Value"
					className="control"
					onChange={(event) =>
						replace({ ...row, value: event.target.value })
					}
					value={row.value === "repeat" ? "repeat" : "reminder"}
				>
					<option value="reminder">a reminder</option>
					<option value="repeat">a repeat</option>
				</select>
			);
		if (operator.needs === "option" || operator.needs === "yesno") {
			const yesno = operator.needs === "yesno";
			const at = Array.isArray(row.value) ? row.value[0] : row.value;
			return (
				<select
					aria-label="Value"
					className="control"
					onChange={(event) =>
						replace({
							...row,
							value: yesno ? event.target.value === "yes" : event.target.value,
						})
					}
					value={yesno ? (at === true ? "yes" : "no") : String(at ?? "")}
				>
					{yesno ? (
						<>
							<option value="yes">ticked</option>
							<option value="no">not ticked</option>
						</>
					) : (
						<>
							{column?.options?.some((o) => o.id === at) ? null : (
								<option value={String(at ?? "")}>Choose…</option>
							)}
							{column?.options?.map((o) => (
								<option key={o.id} value={o.id}>
									{o.name}
								</option>
							))}
						</>
					)}
				</select>
			);
		}
		const text =
			typing?.key === row.key ? typing.text : String(row.value ?? "");
		return (
			<input
				aria-label="Value"
				className="control"
				maxLength={200}
				onBlur={commit}
				onChange={(event) => {
					done.current = false;
					setTyping({ key: row.key, text: event.target.value });
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) commit();
				}}
				step="any"
				type={
					operator.needs === "number"
						? "number"
						: operator.needs === "day"
							? "date"
							: "text"
				}
				value={text}
			/>
		);
	};

	return (
		<div className="db-filter">
			<div className="menu-h">Show entries where</div>
			{blocked ? (
				<p className="err db-note" role="alert">
					{blocked}
				</p>
			) : null}
			{other ? (
				<p className="db-changed db-note" role="status">
					This view was changed meanwhile. Saving replaces its filter.
				</p>
			) : null}
			{draft.rows.length > 1 ? (
				<div className="db-cond">
					<select
						aria-label="How many have to fit"
						className="control"
						onChange={(event) =>
							save({ ...typed(), match: event.target.value as "all" | "any" })
						}
						value={draft.match}
					>
						<option value="all">All of these fit</option>
						<option value="any">Any of these fits</option>
					</select>
				</div>
			) : null}
			{draft.rows.map((row, i) => {
				const column = columnByRef(schema, row.column);
				const operators = column ? operatorsFor(column.type) : [];
				const operator = operators.find((o) => o.op === row.op);
				return (
					// biome-ignore lint/a11y/useSemanticElements: a group of the controls of one condition, not a form
					<div
						aria-label={`Condition ${i + 1}`}
						className="db-cond"
						key={row.key}
						role="group"
					>
						{column ? (
							<>
								<select
									aria-label="Column"
									className="control"
									onChange={(event) =>
										replace({
											...newCondition(schema, event.target.value),
											key: row.key,
										})
									}
									value={row.column}
								>
									{columnsOf(schema).map((c) => (
										<option key={c.id} value={c.id}>
											{c.name}
										</option>
									))}
								</select>
								<select
									aria-label="Comparison"
									className="control"
									onChange={(event) =>
										replace({
											...newCondition(schema, row.column, event.target.value),
											key: row.key,
										})
									}
									value={row.op}
								>
									{operator ? null : (
										<option value={row.op}>not understood</option>
									)}
									{operators.map((o) => (
										<option key={o.op} value={o.op}>
											{o.label}
										</option>
									))}
								</select>
								{operator ? value(row, operator) : null}
							</>
						) : (
							<span className="dim">A deleted column</span>
						)}
						<Button
							aria-label={`Remove condition ${i + 1}`}
							disabled={blocked !== null}
							icon="x"
							iconOnly
							onClick={() =>
								save({
									...typed(),
									rows: typed().rows.filter((r) => r.key !== row.key),
								})
							}
							size="sm"
							variant="ghost"
						/>
					</div>
				);
			})}
			<button
				className="menu-item"
				data-autofocus
				disabled={blocked !== null || draft.rows.length >= 20}
				onClick={() => add(TITLE_COLUMN)}
				type="button"
			>
				<Icon name="plus" />
				<span>Add a condition</span>
			</button>
		</div>
	);
}

// --- sort --------------------------------------------------------------------------------------------------------------

export function SortPanel({
	schema,
	sorts,
	blocked,
	change,
}: {
	schema: DbSchema;
	sorts: readonly DbSort[];
	blocked: string | null;
	change(sorts: DbSort[] | undefined): void;
}) {
	// Sorts by a column that is gone do nothing and are left behind by the next pick.
	const used = sorts.filter((s) => columnByRef(schema, s.column));
	const further = columnsOf(schema).filter(
		(c) => !used.some((s) => s.column === c.id),
	);
	return (
		<>
			<div className="menu-h">Sort by</div>
			{blocked ? (
				<p className="err db-note" role="alert">
					{blocked}
				</p>
			) : null}
			{columnsOf(schema).map((c, i) => {
				const sort = used.find((s) => s.column === c.id);
				return (
					<button
						aria-label={(sort && sortLabel(schema, sort)) ?? c.name}
						aria-pressed={sort !== undefined}
						className="menu-item"
						data-autofocus={i === 0 || undefined}
						disabled={blocked !== null}
						key={c.id}
						onClick={() => change(pickSort(used, c.id))}
						type="button"
					>
						<Icon name={iconOf(c)} />
						<span>{c.name}</span>
						{sort ? (
							<span aria-hidden="true" className="menu-r">
								<Icon
									name={sort.dir === "asc" ? "arrow-up" : "arrow-down"}
									size="sm"
								/>
							</span>
						) : null}
					</button>
				);
			})}
			{used.length > 0 && used.length < 5 && further.length > 0 ? (
				<div className="db-cond">
					<select
						aria-label="Then by"
						className="control"
						disabled={blocked !== null}
						onChange={(event) => change(addSort(used, event.target.value))}
						value=""
					>
						<option value="">Then by…</option>
						{further.map((c) => (
							<option key={c.id} value={c.id}>
								{c.name}
							</option>
						))}
					</select>
				</div>
			) : null}
			<button
				className="menu-item"
				disabled={blocked !== null}
				onClick={() => change(undefined)}
				type="button"
			>
				<Icon name="x" />
				<span>No sorting (own order)</span>
			</button>
		</>
	);
}

// --- what the view shows -----------------------------------------------------------------------------------------------

export function Chips({
	schema,
	filter,
	sorts,
	note,
	onFilter,
	onSorts,
}: {
	schema: DbSchema;
	filter: DbFilter | undefined;
	sorts: readonly DbSort[];
	/** Whose filter and order this is. */
	note: string;
	/** Without these, nothing can be removed. */
	onFilter?: (filter: DbFilter | undefined) => void;
	onSorts?: (sorts: DbSort[] | undefined) => void;
}) {
	const conditions = (filter?.conditions ?? []).flatMap((condition, at) => {
		const label = conditionLabel(schema, condition);
		return label ? [{ label, at }] : [];
	});
	const order = sorts.flatMap((sort) => {
		const label = sortLabel(schema, sort);
		return label ? [{ label, column: sort.column }] : [];
	});
	if (!conditions.length && !order.length) return null;
	const without = (at: number) => {
		const rest = (filter as DbFilter).conditions.filter((_, i) => i !== at);
		onFilter?.(
			rest.length ? { ...(filter as DbFilter), conditions: rest } : undefined,
		);
	};
	return (
		<div className="db-chips">
			{filter?.match === "any" && conditions.length > 1 ? (
				<span>Any of</span>
			) : null}
			{conditions.map(({ label, at }) => (
				<button
					aria-label={`Remove the filter: ${label}`}
					className="chip"
					disabled={!onFilter}
					key={at}
					onClick={() => without(at)}
					type="button"
				>
					<span className="truncate">{label}</span>
					<Icon name="x" size="xs" />
				</button>
			))}
			{order.map(({ label, column }) => (
				<button
					aria-label={`Remove the sort: ${label}`}
					className="chip"
					disabled={!onSorts}
					key={column}
					onClick={() => {
						const rest = sorts.filter((s) => s.column !== column);
						onSorts?.(rest.length ? rest : undefined);
					}}
					type="button"
				>
					<Icon name="arrows-up-down" size="xs" />
					<span className="truncate">{label}</span>
					<Icon name="x" size="xs" />
				</button>
			))}
			<span>{note}</span>
		</div>
	);
}

// --- the place of one entry --------------------------------------------------------------------------------------------

export function RowPanel({
	title,
	at,
	of,
	blocked,
	move,
}: {
	title: string;
	at: number;
	of: number;
	/** Why it cannot be moved. */
	blocked: string | null;
	move(to: number): void;
}) {
	const item = (icon: IconName, label: string, to: number, first?: boolean) => (
		<button
			aria-disabled={to < 0 || to >= of || to === at || undefined}
			className="menu-item"
			data-autofocus={first || undefined}
			onClick={() => move(to)}
			type="button"
		>
			<Icon name={icon} />
			<span>{label}</span>
		</button>
	);
	return (
		<>
			<div className="menu-h truncate">{title}</div>
			{blocked ? (
				<p className="dim db-note">{blocked}</p>
			) : (
				<>
					{item("arrow-up", "Move up", at - 1, true)}
					{item("arrow-down", "Move down", at + 1)}
					{item("arrow-up", "Move to the top", 0)}
					{item("arrow-down", "Move to the bottom", of - 1)}
				</>
			)}
		</>
	);
}

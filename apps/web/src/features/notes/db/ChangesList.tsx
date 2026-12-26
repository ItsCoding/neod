// What was changed in one entry: which field, from what to what, when and by which device, and one value put back.
// Values are shown as in the table, as text only: nothing of them runs or is loaded.
import {
	applyCommand,
	asDate,
	type DbColumn,
	type DbEntry,
	type DbSchema,
	dbState,
	type NotesDbEntryChange,
	reminderValueText,
	TITLE_COLUMN,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useNotesApi } from "../queries";
import { versionWhen } from "../versions/model";
import { type CellContext, Choice, filesOf } from "./CellValue";
import { dbHistoryKeys, useReadAgain } from "./HistoryDialog";
import { dateLabel, isEditableType, titleColumn } from "./model";
import { plainError } from "./plain-error";
import { WRITTEN } from "./written";

/** Longer texts are cut, with a way to read all. */
const SHORT = 120;
/** How many kept states are looked through for the name of a column that went. */
const LOOK_BACK = 20;

const same = (a: unknown, b: unknown) =>
	JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function Text({ children }: { children: string }) {
	const [all, setAll] = useState(false);
	const long = children.length > SHORT || children.split("\n").length > 3;
	if (!long) return <span className="db-log-text">{children}</span>;
	const short = children.split("\n").slice(0, 3).join("\n").slice(0, SHORT);
	return (
		<span className="db-log-text">
			{all ? children : `${short.trimEnd()}… `}
			<button
				aria-expanded={all}
				className="db-log-more"
				onClick={() => setAll(!all)}
				type="button"
			>
				{all ? "Show less" : "Show all"}
			</button>
		</span>
	);
}

function Value({
	column,
	value,
	context,
}: {
	column: DbColumn;
	value: unknown;
	context: CellContext;
}): ReactNode {
	const empty = <span className="dim">empty</span>;
	if (column.type === "checkbox")
		return value === true ? "ticked" : "not ticked";
	if (value === null || value === undefined) return empty;
	switch (column.type) {
		case "date": {
			const date = asDate(value);
			return date ? dateLabel(date, context.today, context.timeZone) : empty;
		}
		case "choice":
		case "choices": {
			const ids = Array.isArray(value) ? value : [value];
			return ids.length === 0
				? empty
				: ids.map((id) =>
						column.options?.some((o) => o.id === id) ? (
							<Choice column={column} id={id} key={String(id)} />
						) : (
							<span className="dim" key={String(id)}>
								a deleted choice
							</span>
						),
					);
		}
		case "file":
			return (
				filesOf(value)
					.map((f) => f.name)
					.join(", ") || empty
			);
		case "page":
			return context.pageTitle(String(value)) ?? "A deleted page";
		case "reminder":
			return reminderValueText(value, context.timeZone, WRITTEN) || empty;
		default: {
			if (typeof value === "object") {
				const { name } = value as { name?: unknown };
				return typeof name === "string" ? (
					<Text>{name}</Text>
				) : (
					<span className="dim">Needs a newer neod</span>
				);
			}
			return <Text>{String(value)}</Text>;
		}
	}
}

/** "Quote: added a.pdf, removed b.pdf" */
function files(before: unknown, after: unknown): string {
	const names = (from: unknown, without: unknown) =>
		filesOf(from)
			.filter((f) => !filesOf(without).some((o) => o.fileId === f.fileId))
			.map((f) => f.name)
			.join(", ");
	const added = names(after, before);
	const removed = names(before, after);
	return (
		[added && `added ${added}`, removed && `removed ${removed}`]
			.filter(Boolean)
			.join(", ") || "files in another order"
	);
}

/** The columns that changes name and the database has no more, as the newest kept state had them. */
function useGoneColumns(databaseId: string, ids: string[]) {
	const api = useNotesApi().db;
	return useQuery({
		queryKey: ["notes", "db", databaseId, "gone-columns", ids],
		enabled: ids.length > 0,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
		queryFn: async () => {
			const found: Record<string, DbColumn> = {};
			const versions = await api.history.versions({ id: databaseId });
			for (const version of versions.slice(0, LOOK_BACK)) {
				const { schema } = await api.history.versionContent({
					id: databaseId,
					versionId: version.id,
				});
				for (const column of schema.columns)
					if (ids.includes(column.id)) found[column.id] ??= column;
				if (ids.every((id) => found[id])) break;
			}
			return found;
		},
	});
}

/** Whether the value can be set again: the column is there and takes it, and it is not what is there now. */
function canPutBack(
	schema: DbSchema,
	entry: DbEntry,
	column: DbColumn,
	change: NotesDbEntryChange,
): boolean {
	const isTitle = column.id === TITLE_COLUMN;
	if (!isTitle && !isEditableType(column.type)) return false;
	const now = isTitle ? entry.title : entry.values[column.id];
	if (same(now, change.before)) return false;
	return applyCommand(dbState(schema, [entry]), {
		op: "entry.set",
		entry: entry.id,
		column: column.id,
		value: change.before,
	}).ok;
}

export function ChangesList({
	databaseId,
	entry,
	context,
	rev,
	online,
	locked,
	now,
	onPutBack,
}: {
	databaseId: string;
	entry: DbEntry;
	context: CellContext;
	rev: number;
	online: boolean;
	locked: boolean;
	now: number;
	onPutBack(column: DbColumn, value: unknown): void;
}) {
	const api = useNotesApi().db;
	const { schema } = context;
	const key = dbHistoryKeys.changes(databaseId, entry.id);
	const list = useQuery({
		queryKey: key,
		queryFn: () => api.history.entry({ id: databaseId, entryId: entry.id }),
		refetchOnMount: "always",
	});
	useReadAgain(key, rev);
	const columnOf = (field: string) =>
		field === TITLE_COLUMN
			? titleColumn(schema)
			: schema.columns.find((c) => c.id === field);
	const unknown = [
		...new Set(
			(list.data ?? [])
				.map((c) => c.field)
				.filter((f) => f !== "entry" && f !== "deleted" && !columnOf(f)),
		),
	].sort();
	const gone = useGoneColumns(databaseId, unknown);

	if (!list.data) {
		if (list.isError)
			return (
				<Banner
					action={<RetryButton onClick={() => void list.refetch()} />}
					kind="error"
					title="Could not load the changes"
				>
					{plainError(list.error)}
				</Banner>
			);
		return online ? (
			<Skeleton kind="rows" lines={5} />
		) : (
			<p className="dim" role="status">
				The changes are shown when the connection is back.
			</p>
		);
	}
	if (list.data.length === 0)
		return <p className="dim db-log-none">Nothing was changed yet.</p>;

	const what = (change: NotesDbEntryChange) => {
		const { field, before, after } = change;
		if (field === "entry") return "Entry made";
		if (field === "deleted")
			return after === null ? "Entry brought back" : "Entry deleted";
		const here = columnOf(field);
		const column = here ?? gone.data?.[field];
		if (!column) return "A column that was deleted: changed";
		// A change of type gives the column a new id under the same name.
		const retyped = schema.columns.some(
			(c) => c.name === column.name && c.type !== column.type,
		);
		const name = here
			? column.name
			: `${column.name} (${retyped ? "before its type changed" : "deleted column"})`;
		if (column.type === "file")
			return (
				<>
					<span>{name}:</span> {files(before, after)}
				</>
			);
		return (
			<>
				<span>{name}:</span>{" "}
				<Value column={column} context={context} value={before} /> →{" "}
				<Value column={column} context={context} value={after} />
			</>
		);
	};

	return (
		<ul aria-label="Changes of this entry" className="db-log">
			{list.data.map((change) => {
				const column = columnOf(change.field);
				const offered =
					!locked &&
					entry.deletedAt === null &&
					column !== undefined &&
					canPutBack(schema, entry, column, change);
				return (
					<li key={change.seq}>
						<time>{versionWhen(change.at, now, context.timeZone)}</time>
						<div className="db-log-what">
							<span>{what(change)}</span>
							{change.device ? <small>{change.device}</small> : null}
						</div>
						{offered && column ? (
							<Button
								aria-label={`Put back ${column.name}`}
								onClick={() => onPutBack(column, change.before)}
								size="sm"
								variant="ghost"
							>
								Put back
							</Button>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}

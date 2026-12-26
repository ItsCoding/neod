import {
	asDate,
	type DbColumn,
	type DbEntry,
	type DbFileRef,
	type DbSchema,
	DbThingValue,
	linkHref,
	noteFileUrl,
	reminderValueText,
	TITLE_COLUMN,
} from "@neo/shared";
import clsx from "clsx";
import { memo } from "react";
import { Icon } from "@/components/icons";
import { ThingStatusValue, ThingValue } from "../things/react";
import { statusThing } from "../things/source";
import { dateLabel, dateTone, isShownType } from "./model";
import { ReminderSigns } from "./ReminderSigns";
import { WRITTEN } from "./written";

export type CellContext = {
	schema: DbSchema;
	/** Today as a plain day. */
	today: string;
	/** The server's zone: times are shown in it. */
	timeZone: string;
	pageTitle(id: string): string | undefined;
};

export const rawCell = (entry: DbEntry, column: DbColumn): unknown =>
	column.id === TITLE_COLUMN ? entry.title : entry.values[column.id];

export const filesOf = (value: unknown): DbFileRef[] =>
	Array.isArray(value) ? (value as DbFileRef[]) : [];

export function Choice({ column, id }: { column: DbColumn; id: unknown }) {
	const option = column.options?.find((o) => o.id === id);
	return option ? (
		<span className={`db-choice db-c-${option.colour}`}>{option.name}</span>
	) : null;
}

const isDone = (schema: DbSchema, entry: DbEntry): boolean => {
	const done = schema.roles.done;
	if (!done) return false;
	const value = entry.values[done.column];
	return done.option ? value === done.option : value === true;
};

/** What a cell of the table shows. A link and a file name are links of their own; the grid keeps them out of the tab order. */
/** Memoised: scrolling a long table draws the rows anew, not what stands in them. */
export const CellValue = memo(function CellValue({
	entry,
	column,
	context,
}: {
	entry: DbEntry;
	column: DbColumn;
	context: CellContext;
}) {
	const value = rawCell(entry, column);
	if (!isShownType(column.type))
		return <span className="dim">Needs a newer neod</span>;
	if (column.type === "status") {
		const thing = statusThing(context.schema, entry, column);
		return thing ? <ThingStatusValue value={thing} /> : null;
	}
	if (column.type === "checkbox")
		return (
			// The whole cell ticks it (and Space or Enter on the cell): the box only shows.
			<input
				aria-label={`${column.name} of ${entry.title}`}
				checked={value === true}
				className="db-check"
				readOnly
				tabIndex={-1}
				type="checkbox"
			/>
		);
	if (value === undefined) return null;
	switch (column.type) {
		case "date": {
			const date = asDate(value);
			if (!date) return null;
			const due = context.schema.roles.due?.column === column.id;
			const tone =
				due && !isDone(context.schema, entry)
					? dateTone(date, context.today, context.timeZone)
					: "";
			return (
				<span className={clsx("truncate", tone && `db-${tone}`)}>
					{dateLabel(date, context.today, context.timeZone)}
				</span>
			);
		}
		case "choice":
			return <Choice column={column} id={value} />;
		case "choices":
			return (
				<>
					{(Array.isArray(value) ? value : []).map((id) => (
						<Choice column={column} id={id} key={String(id)} />
					))}
				</>
			);
		case "link": {
			const href = linkHref(String(value));
			return href ? (
				<a
					className="db-link truncate"
					href={href}
					rel="noopener noreferrer"
					tabIndex={-1}
					target="_blank"
				>
					{String(value)}
				</a>
			) : (
				<span className="truncate">{String(value)}</span>
			);
		}
		case "file":
			return (
				<>
					{filesOf(value).map((file) => (
						<a
							className="db-file"
							href={noteFileUrl(file.fileId)}
							key={file.fileId}
							rel="noopener noreferrer"
							tabIndex={-1}
							target="_blank"
						>
							<Icon name="paperclip" size="xs" />
							{file.name}
						</a>
					))}
				</>
			);
		case "thing": {
			const thing = DbThingValue.safeParse(value);
			return thing.success ? <ThingValue value={thing.data} /> : null;
		}
		case "page":
			return (
				<span className="db-file">
					<Icon name="file-text" size="xs" />
					{context.pageTitle(String(value)) ?? "A deleted page"}
				</span>
			);
		case "reminder": {
			const words = reminderValueText(value, context.timeZone, WRITTEN);
			return (
				<>
					<ReminderSigns value={value} />
					<span className="truncate">{words}</span>
				</>
			);
		}
		default:
			return <span className="truncate">{String(value)}</span>;
	}
});

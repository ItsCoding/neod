// Which column a board groups by; without one that can be, a "Status" column is offered.
import type { DbSchema } from "@neo/shared";
import { Icon } from "@/components/icons";
import { typeInfo } from "../model";
import { groupable } from "./board-model";

export function GroupChooser({
	schema,
	current,
	blocked,
	onColumn,
	onStatus,
}: {
	schema: DbSchema;
	current?: string;
	/** Why nothing can be chosen just now. */
	blocked?: string | null;
	onColumn(column: string): void;
	onStatus(): void;
}) {
	const columns = schema.columns.filter(groupable);
	if (blocked)
		return (
			<p className="err db-note" role="alert">
				{blocked}
			</p>
		);
	return (
		<div className="db-group-choice">
			{columns.map((column, i) => (
				<button
					aria-current={column.id === current || undefined}
					className="menu-item"
					data-autofocus={i === 0 || undefined}
					key={column.id}
					onClick={() => onColumn(column.id)}
					type="button"
				>
					<Icon name={typeInfo(column.type).icon} />
					<span>Group by {column.name}</span>
				</button>
			))}
			{columns.length ? null : (
				<>
					<p className="dim t11 db-note">
						A board needs a column with choices or a tick. There is none yet.
					</p>
					<button
						className="menu-item"
						data-autofocus
						disabled={schema.columns.length >= 50}
						onClick={onStatus}
						type="button"
					>
						<Icon name="plus" />
						<span>Add a “Status” column</span>
					</button>
					<p className="dim t11 db-note">With To do, Doing and Done.</p>
				</>
			)}
		</div>
	);
}

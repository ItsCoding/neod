// The head of a database shown inside a note: name, views, the filter of this place, search and the block's menu.
import type { DbFilter, DbSchema, DbView } from "@neo/shared";
import clsx from "clsx";
import type { Ref } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Menu } from "@/components/ui/menu";
import { conditionLabel } from "./model";

/** A place in a note that shows a database. */
export type DbPlace = {
	/** Tells this place from others that show the same database. */
	key: string;
	viewId: string | null;
	extra: DbFilter | undefined;
	/** The stored filter is of a later version. */
	extraUnknown: boolean;
	/** Keeps the view that was picked; absent where the page cannot be changed. */
	onView?(id: string): void;
	/** Absent where the page cannot be changed. */
	onExtra?(filter: DbFilter | undefined): void;
	onOpen(): void;
	/** Takes the block out of the page; absent where the page cannot be changed. */
	onRemove?(): void;
	/** An arrow past the first or last row. */
	onLeave(to: "up" | "down"): void;
};

function filterWords(schema: DbSchema, filter: DbFilter): string {
	const parts = filter.conditions.flatMap(
		(c) => conditionLabel(schema, c) ?? [],
	);
	return parts.join(filter.match === "any" ? " or " : " and ");
}

export function BlockBar({
	name,
	place,
	schema,
	views,
	viewId,
	onView,
	onFilter,
	filterRef,
	searchOpen,
	online,
	onSearch,
}: {
	name: string;
	place: DbPlace;
	schema: DbSchema;
	views: readonly DbView[];
	viewId: string | null;
	onView(id: string): void;
	/** Opens the filter of this place. */
	onFilter(): void;
	filterRef: Ref<HTMLButtonElement>;
	searchOpen: boolean;
	online: boolean;
	onSearch(): void;
}) {
	const only = place.extra ? filterWords(schema, place.extra) : "";
	const editable = online && place.onExtra !== undefined;
	return (
		<div className="db-blockbar">
			<button className="db-blockname" onClick={place.onOpen} type="button">
				<Icon name="table" size="sm" />
				<span className="truncate">{name}</span>
			</button>
			<div aria-label="Views" className="seg db-blockviews" role="tablist">
				{views.map((v) => (
					<button
						aria-selected={v.id === viewId}
						key={v.id}
						onClick={() => onView(v.id)}
						role="tab"
						type="button"
					>
						{v.name}
					</button>
				))}
			</div>
			{place.extraUnknown ? (
				<span className="db-only-later">
					The filter of this place needs a newer neod and is not applied.
				</span>
			) : only ? (
				<span className="db-only">
					<button
						aria-haspopup="dialog"
						className="db-only-words"
						disabled={!editable}
						onClick={onFilter}
						ref={filterRef}
						title="This filter is only for this block"
						type="button"
					>
						<span className="truncate">Only here: {only}</span>
					</button>
					{editable ? (
						<button
							aria-label="Show everything here"
							className="db-only-x"
							onClick={() => place.onExtra?.(undefined)}
							type="button"
						>
							<Icon name="x" size="xs" />
						</button>
					) : null}
				</span>
			) : editable ? (
				<button
					aria-haspopup="dialog"
					className="db-only db-only-add"
					onClick={onFilter}
					ref={filterRef}
					type="button"
				>
					+ Filter for this place
				</button>
			) : null}
			<span className="db-blocksp" />
			<Button
				aria-label={`Search in ${name}`}
				aria-pressed={searchOpen}
				className={clsx(searchOpen && "db-on")}
				disabled={!online}
				icon="search"
				iconOnly
				onClick={onSearch}
				size="sm"
				variant="ghost"
			/>
			<Button
				aria-label={`Open ${name} as a page`}
				icon="arrow-up-right"
				iconOnly
				onClick={place.onOpen}
				size="sm"
				variant="ghost"
			/>
			<Menu
				align="end"
				items={[
					{
						label: "Open database",
						icon: "arrow-up-right",
						onSelect: place.onOpen,
					},
					...(editable
						? [
								{
									label: "Filter for this place…",
									icon: "filter" as const,
									// After the menu has closed, so that the filter keeps the focus.
									onSelect: () => void setTimeout(onFilter, 0),
								},
							]
						: []),
					...(place.onRemove
						? [
								{
									label: "Remove this block",
									icon: "x" as const,
									onSelect: place.onRemove,
								},
								{ heading: `The database “${name}” stays.` },
							]
						: []),
				]}
				label={`Block menu of ${name}`}
				trigger={
					<Button
						aria-label={`Block menu of ${name}`}
						icon="more-horizontal"
						iconOnly
						size="sm"
						variant="ghost"
					/>
				}
			/>
		</div>
	);
}

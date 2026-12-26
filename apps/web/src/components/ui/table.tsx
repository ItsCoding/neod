import clsx from "clsx";
import type { MouseEvent, ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { useWideLayout } from "@/features/native/app-host";
import { Empty } from "./empty";
import { Kebab, type MenuItem } from "./menu";

export type Column<R> = {
	key: string;
	label?: string;
	align?: "r";
	width?: string;
	/** Accessible header text for columns without a visible label (e.g. row actions). */
	srLabel?: string;
	/** Header cell content in place of the label (a select-all checkbox). */
	head?: ReactNode;
	sortable?: boolean;
	/**
	 * The cell of this column is the row's link (the one with the name the screen reader reads). Without it the link is the first
	 * column that is not the `select` column. Never put it on a column whose cell holds the row's own controls.
	 */
	link?: true;
	render?: (row: R, index: number) => ReactNode;
};
export type SortState = { key: string; dir: "asc" | "desc" };

const cell = <R,>(c: Column<R>, row: R, i: number): ReactNode =>
	c.render
		? c.render(row, i)
		: String((row as Record<string, unknown>)[c.key] ?? "");

/** Index of the column that holds the row link: the one marked `link`, else the first that is not the `select` column. */
function linkColumn<R>(columns: Column<R>[]): number {
	const marked = columns.findIndex((c) => c.link);
	return marked >= 0 ? marked : columns.findIndex((c) => c.key !== "select");
}

/**
 * Rows with an href navigate on click (through `onNavigate`, else the router: `useGo`) unless the click hit a link, button or input inside. A click inside a portal
 * (a menu or dialog opened from the row) bubbles through React to the row but is not in its DOM: not a row click.
 */
function rowClick(href: string | undefined, navigate: (href: string) => void) {
	return href
		? (e: MouseEvent) => {
				if (!e.currentTarget.contains(e.target as Node)) return;
				if (
					(e.target as HTMLElement).closest(
						"a,button,input,select,textarea,label",
					)
				)
					return;
				navigate(href);
			}
		: undefined;
}

/**
 * The link cell (see `Column.link`) of a row that goes somewhere is a real link (design rule: keyboard, middle click, "open in new tab" and screen
 * readers all work); it fills the cell (a click elsewhere on the row is `rowClick`). A plain click navigates through `navigate`
 * (the router or the window), any other click is left to the browser.
 */
function RowLink({
	href,
	navigate,
	children,
}: {
	href: string;
	navigate: (href: string) => void;
	children: ReactNode;
}) {
	return (
		<a
			className="row-link"
			href={href}
			onClick={(event) => {
				if (!isPlainClick(event)) return;
				// A control inside the link (a button, a checkbox) keeps its own click.
				const hit = (event.target as Element).closest(
					"a,button,input,select,textarea,label",
				);
				if (hit !== event.currentTarget) return;
				event.preventDefault();
				navigate(href);
			}}
		>
			{children}
		</a>
	);
}

export function Tile({ icon, lg }: { icon: IconName; lg?: boolean }) {
	return (
		<span className={clsx("tile", lg && "tile-lg")}>
			<Icon name={icon} />
		</span>
	);
}

/** Icon tile plus title and sub line (first table column). */
export function NameCell({
	icon,
	title,
	sub,
	tile,
}: {
	icon: IconName;
	title: string;
	sub?: string;
	/** Another tile than the plain one with `icon`. */
	tile?: ReactNode;
}) {
	return (
		<div className="cell-name">
			{tile ?? <Tile icon={icon} />}
			<div className="name-2">
				<b>{title}</b>
				{sub ? <span>{sub}</span> : null}
			</div>
		</div>
	);
}

export function MiniBar({ pct, label }: { pct: number; label?: string }) {
	const w = Math.min(100, Math.max(3, pct * 2.2));
	return (
		<div className="mini-bar">
			<b>{label ?? `${Math.round(pct)}%`}</b>
			<i style={{ "--w": `${w}%` } as React.CSSProperties} />
		</div>
	);
}

/** Stacked row for phones. `lead` and `trail` are free content. */
export function ListRow({
	lead,
	title,
	sub,
	trail,
	href,
	onNavigate,
	menu,
	menuLabel,
	chevron = true,
	quiet = false,
}: {
	lead?: ReactNode;
	title: ReactNode;
	sub?: ReactNode;
	trail?: ReactNode;
	/** The chevron of a row that goes somewhere; off where the trail already says so (an arrow for another app). */
	chevron?: boolean;
	href?: string;
	onNavigate?: (href: string) => void;
	menu?: MenuItem[];
	/** The name of the menu button (default "More actions"). */
	menuLabel?: string;
	/** Drawn faded: what the row names is not there yet. */
	quiet?: boolean;
}) {
	const go = useGo();
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: whole-row tap target; the row's own controls stay keyboard reachable
		// biome-ignore lint/a11y/useKeyWithClickEvents: see above
		<div
			className={clsx("lrow", href && "is-link", quiet && "is-quiet")}
			data-href={href}
			onClick={rowClick(href, onNavigate ?? go)}
		>
			{lead}
			<div className="name-2">
				<b>{title}</b>
				{sub ? <span>{sub}</span> : null}
			</div>
			{trail ? <div className="lrow-trail">{trail}</div> : null}
			{menu ? (
				<Kebab items={menu} label={menuLabel} />
			) : href && chevron ? (
				<span className="lrow-chev">
					<Icon name="chevron-right" />
				</span>
			) : null}
		</div>
	);
}

export function List({ children }: { children: ReactNode }) {
	return (
		<div className="card tbl-card">
			<div className="list">{children}</div>
		</div>
	);
}

type TableProps<R> = {
	columns: Column<R>[];
	rows: R[];
	rowKey: (row: R) => string;
	rowHref?: (row: R) => string | undefined;
	/** Extra `data-*` attributes of a row, e.g. `data-bad` for the red crash-loop row. */
	rowAttrs?: (row: R) => Record<`data-${string}`, string | boolean | undefined>;
	onNavigate?: (href: string) => void;
	sort?: SortState;
	onSort?: (sort: SortState) => void;
	sticky?: boolean;
	compact?: boolean;
	empty?: ReactNode;
};

/** Desktop data table in a card. */
export function Table<R>({
	columns,
	rows,
	rowKey,
	rowHref,
	rowAttrs,
	onNavigate,
	sort,
	onSort,
	sticky,
	compact,
	empty,
}: TableProps<R>) {
	const go = useGo();
	const linkAt = linkColumn(columns);
	return (
		<div className="card tbl-card">
			<div className="tbl-scroll">
				<table
					className={clsx("tbl", sticky && "sticky", compact && "compact")}
				>
					<thead>
						<tr>
							{columns.map((c) => {
								const on = sort?.key === c.key;
								return (
									<th
										key={c.key}
										className={c.align}
										data-col={c.key}
										style={c.width ? { width: c.width } : undefined}
										aria-sort={
											on
												? sort?.dir === "desc"
													? "descending"
													: "ascending"
												: undefined
										}
									>
										{c.sortable ? (
											<button
												type="button"
												className="sort"
												onClick={() =>
													onSort?.({
														key: c.key,
														dir: on && sort?.dir === "asc" ? "desc" : "asc",
													})
												}
											>
												{c.label}
												<Icon
													name={
														on
															? sort?.dir === "desc"
																? "arrow-down"
																: "arrow-up"
															: "chevrons-up-down"
													}
												/>
											</button>
										) : (
											(c.head ??
											c.label ?? <span className="sr-only">{c.srLabel}</span>)
										)}
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody>
						{rows.length ? (
							rows.map((row, i) => {
								const href = rowHref?.(row);
								return (
									<tr
										key={rowKey(row)}
										data-href={href}
										onClick={rowClick(href, onNavigate ?? go)}
										{...rowAttrs?.(row)}
									>
										{columns.map((c, ci) => (
											<td key={c.key} className={c.align} data-col={c.key}>
												{ci === linkAt && href ? (
													<RowLink href={href} navigate={onNavigate ?? go}>
														{cell(c, row, i)}
													</RowLink>
												) : (
													cell(c, row, i)
												)}
											</td>
										))}
									</tr>
								);
							})
						) : (
							<tr>
								<td colSpan={columns.length}>
									{empty ?? (
										<Empty
											icon="search"
											title="Nothing here yet"
											text="No rows match."
										/>
									)}
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>
		</div>
	);
}

type ResponsiveTableProps<R> = TableProps<R> & {
	/** Kebab menu (always visible). */
	menu?: (row: R) => MenuItem[];
	/** What the row's menu button is called ("More actions for jellyfin"); default "More actions". */
	menuLabel?: (row: R) => string;
	/** Hover action on desktop rows. */
	quick?: (row: R) => ReactNode;
	/** Phone list row: tile, title, sub line, right side. Defaults come from the first two columns. */
	lead?: (row: R) => ReactNode;
	title?: (row: R) => ReactNode;
	sub?: (row: R) => ReactNode;
	trail?: (row: R) => ReactNode;
};

/** Table at >= 720 px, list rows below. Only one of the two is rendered (matchMedia). */
export function ResponsiveTable<R>(props: ResponsiveTableProps<R>) {
	const desktop = useWideLayout();
	const {
		columns,
		rows,
		menu,
		menuLabel,
		quick,
		lead,
		title,
		sub,
		trail,
		...table
	} = props;
	if (desktop) {
		const withActions: Column<R>[] =
			menu || quick
				? [
						...columns,
						{
							key: "_actions",
							srLabel: "Actions",
							align: "r",
							width: "90px",
							render: (row) => (
								<div className="cell-actions">
									{quick?.(row)}
									{menu ? (
										<Kebab items={menu(row)} label={menuLabel?.(row)} />
									) : null}
								</div>
							),
						},
					]
				: columns;
		return (
			<div className="rt">
				<div className="rt-table">
					<Table columns={withActions} rows={rows} {...table} />
				</div>
			</div>
		);
	}
	return (
		<div className="rt">
			<div className="rt-list">
				{rows.length ? (
					<List>
						{rows.map((row, i) => (
							<ListRow
								key={table.rowKey(row)}
								lead={lead?.(row)}
								title={
									title ? title(row) : columns[0] && cell(columns[0], row, i)
								}
								sub={sub?.(row)}
								trail={
									trail
										? trail(row)
										: columns[1]
											? cell(columns[1], row, i)
											: undefined
								}
								href={table.rowHref?.(row)}
								onNavigate={table.onNavigate}
								menu={menu?.(row)}
								menuLabel={menuLabel?.(row)}
							/>
						))}
					</List>
				) : (
					<div className="card tbl-card">
						{table.empty ?? (
							<Empty
								icon="search"
								title="Nothing here yet"
								text="No rows match."
							/>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

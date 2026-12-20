import clsx from "clsx";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";

/** The head of a tile: icon and name on the left, a short aside (a count, a mono note) on the right. */
export function TileHead({
	icon,
	title,
	aside,
}: {
	icon: IconName;
	title: string;
	aside?: ReactNode;
}) {
	return (
		<div className="hm-th">
			<span>
				<Icon name={icon} />
				{title}
			</span>
			{aside ? <em>{aside}</em> : null}
		</div>
	);
}

/** A row inside a tile that opens its own page; it sits above the link of the whole tile. */
export function RowLink({
	href,
	children,
	className,
}: {
	href: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<NavLink href={href} className={clsx("hm-row", className)}>
			{children}
		</NavLink>
	);
}

/** "+ 3 more" under a list that the size cut short. */
export function More({ count }: { count: number }) {
	return count > 0 ? <p className="hm-more">+ {count} more</p> : null;
}

/** How many list rows a tile of this size shows. */
export function rowsFor(size: string, small: number, tall: number): number {
	return size === "1x1" ? small : tall;
}

/** How many list rows a tile shows at each size (the grid's row is 152 px: a head and about four rows, so a tall tile holds eleven). */
export function rowsBy(
	size: string,
	rows: Partial<Record<"1x1" | "2x1" | "1x2" | "2x2" | "row", number>>,
): number {
	return rows[size as keyof typeof rows] ?? rows["2x1"] ?? 3;
}

/**
 * What a tile says when it has nothing to show: its app or feature is off, it needs something turned on first, or there is nothing
 * yet. One line, and a link when there is somewhere to go.
 */
export function TileNote({
	icon,
	title,
	text,
	href,
	linkLabel,
	aside,
}: {
	icon: IconName;
	title: string;
	text: string;
	href?: string;
	linkLabel?: string;
	aside?: ReactNode;
}) {
	return (
		<div className="hm-body">
			<TileHead icon={icon} title={title} aside={aside} />
			<p className="hm-empty">{text}</p>
			{href ? (
				<Button variant="secondary" size="sm" asChild>
					<NavLink href={href}>{linkLabel ?? "Open"}</NavLink>
				</Button>
			) : null}
		</div>
	);
}

/** A tile waiting for its first answer. */
export function TileLoading({
	icon,
	title,
}: {
	icon: IconName;
	title: string;
}) {
	return (
		<div className="hm-body" aria-busy="true">
			<TileHead icon={icon} title={title} />
			<Skeleton lines={3} />
		</div>
	);
}

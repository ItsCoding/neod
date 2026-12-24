import clsx from "clsx";
import {
	type ComponentProps,
	type DragEvent,
	type ReactNode,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { NARROW_BELOW } from "../layout";
import { PathCrumbs } from "../parts/PathCrumbs";
import { useOwnWidth } from "../use-own-width";
import "../files.css";

/**
 * The frame of a volume page: the banner, a bar like the path bar (names instead of a path on the server) and the list.
 * Nothing can be changed here, so dropped files are taken and refused: the browser must not open them.
 */
export function VolumeFrame({
	banner,
	crumbs,
	up,
	onRefresh,
	badge,
	refusal = "Files in a volume cannot be changed here.",
	children,
}: {
	/** What a file dropped onto the page is told. */
	refusal?: string;
	banner: ReactNode;
	crumbs: Omit<ComponentProps<typeof PathCrumbs>, "label" | "currentPage">;
	/** Where "Parent folder" goes; left out, there is nothing above. */
	up?: () => void;
	onRefresh: () => void;
	badge?: ReactNode;
	children: ReactNode;
}) {
	const toast = useToast();
	const box = useRef<HTMLDivElement>(null);
	const width = useOwnWidth(box);
	const takes = (event: DragEvent) => {
		if (!event.dataTransfer.types.includes("Files")) return false;
		event.preventDefault();
		return true;
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only refuses files dropped onto the page
		<div
			className="fb-slot"
			onDragOver={takes}
			onDrop={(event) => {
				if (takes(event)) toast(refusal, { kind: "info" });
			}}
		>
			{banner}
			<div className="fb-split">
				<div className="fb-split-pane">
					<div ref={box} className="fb fb-win">
						<div
							className={clsx(
								"fb-bar",
								width !== undefined && width < NARROW_BELOW && "is-narrow",
							)}
						>
							<Tip text="Parent folder">
								<Button
									variant="ghost"
									size="sm"
									iconOnly
									icon="arrow-up"
									aria-label="Parent folder"
									disabled={!up}
									onClick={up}
								/>
							</Tip>
							<Tip text="Refresh">
								<Button
									variant="ghost"
									size="sm"
									iconOnly
									icon="refresh"
									aria-label="Refresh"
									onClick={onRefresh}
								/>
							</Tip>
							<PathCrumbs {...crumbs} label="Path" currentPage />
							{badge}
						</div>
						<div className="fb-main">
							<section className="fb-pane" aria-label="Files">
								{children}
							</section>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

export interface Sort<K extends string> {
	key: K;
	dir: "asc" | "desc";
}

/** The sorting of a table's columns: a click on the sorted one turns it around. */
export function useSort<K extends string>(first: K) {
	const [sort, setSort] = useState<Sort<K>>({ key: first, dir: "asc" });
	const by = (key: K) =>
		setSort((was) => ({
			key,
			dir: was.key === key && was.dir === "asc" ? "desc" : "asc",
		}));
	return { sort, by };
}

export function SortHead<K extends string>({
	column,
	label,
	className,
	sort,
	onSort,
}: {
	column: K;
	label: string;
	className: string;
	sort: Sort<K>;
	onSort: (column: K) => void;
}) {
	const sorted = sort.key === column;
	return (
		<th
			className={className}
			aria-sort={
				sorted ? (sort.dir === "asc" ? "ascending" : "descending") : "none"
			}
		>
			<button type="button" onClick={() => onSort(column)}>
				{label}
				{sorted ? (
					<Icon
						name={sort.dir === "asc" ? "arrow-up" : "arrow-down"}
						size="xs"
					/>
				) : null}
			</button>
		</th>
	);
}

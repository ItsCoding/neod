import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";

/** From this many folders on there is a filter box. */
export const FILTER_FROM = 12;

/**
 * The top-level folders of iCloud Drive as a tidy grid: a checkbox before each name, one row height, long names cut off with
 * the whole name as a tooltip, "select all / none" and (for many folders) a filter. A controlled list: it only says which
 * folders are ticked. What "all ticked" means (everything, also folders added later) is the caller's business.
 */
export function DriveFolderList({
	folders,
	chosen,
	onChange,
}: {
	folders: readonly string[];
	chosen: readonly string[];
	onChange: (next: string[]) => void;
}) {
	const [filter, setFilter] = useState("");
	const needle = filter.trim().toLowerCase();
	const shown = needle
		? folders.filter((name) => name.toLowerCase().includes(needle))
		: folders;
	const filtered = shown.length !== folders.length;
	const ticked = new Set(chosen);
	const count = folders.filter((name) => ticked.has(name)).length;

	// What is ticked but not offered (a folder that is gone from iCloud) stays as it was.
	const unlisted = chosen.filter((name) => !folders.includes(name));
	const emit = (set: Set<string>) =>
		onChange([...folders.filter((name) => set.has(name)), ...unlisted]);
	const toggle = (name: string, on: boolean) => {
		const next = new Set(ticked);
		if (on) next.add(name);
		else next.delete(name);
		emit(next);
	};
	const setShown = (on: boolean) => {
		const next = new Set(ticked);
		for (const name of shown) {
			if (on) next.add(name);
			else next.delete(name);
		}
		emit(next);
	};
	const allShown = shown.length > 0 && shown.every((name) => ticked.has(name));
	const noneShown = shown.every((name) => !ticked.has(name));

	return (
		<div className="bk-dfl" data-testid="bk-drive-folders">
			<div className="bk-dfl-bar">
				{folders.length >= FILTER_FROM ? (
					<Input
						type="search"
						className="bk-dfl-filter"
						placeholder="Filter folders"
						aria-label="Filter folders"
						value={filter}
						onChange={(event) => setFilter(event.target.value)}
					/>
				) : null}
				<span className="bk-help bk-dfl-count">
					{count} of {folders.length} selected
				</span>
				<span className="bk-dfl-all">
					<Button
						size="sm"
						variant="ghost"
						disabled={allShown || shown.length === 0}
						onClick={() => setShown(true)}
					>
						{filtered ? "Select all shown" : "Select all"}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={noneShown}
						onClick={() => setShown(false)}
					>
						{filtered ? "Select none shown" : "Select none"}
					</Button>
				</span>
			</div>
			{shown.length === 0 ? (
				<p className="bk-help">No folder matches.</p>
			) : (
				<ul className="bk-dfl-grid" aria-label="Drive folders">
					{shown.map((name) => (
						<li key={name}>
							<label className="cb bk-dfl-row" title={name}>
								<input
									type="checkbox"
									checked={ticked.has(name)}
									onChange={(event) => toggle(name, event.target.checked)}
								/>
								<span className="bk-dfl-name">{name}</span>
							</label>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

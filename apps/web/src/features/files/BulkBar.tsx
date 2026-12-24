import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";

/**
 * What can be done with the ticked items: one zip to download, move, copy, delete. It shows only while something is ticked.
 * Changes are left out while the panel only watches a session (`readOnly`).
 */
export function BulkBar({
	count,
	folders,
	readOnly,
	changes = true,
	zip = true,
	copy = true,
	onDownload,
	onMove,
	onCopy,
	onDelete,
	onClear,
}: {
	count: number;
	/** How many of the ticked items are folders. */
	folders: number;
	readOnly: boolean;
	/** False in a browser that cannot change anything: Move, Copy and Delete are left out. */
	changes?: boolean;
	/** False where no zip can be made: only a single file is downloaded. */
	zip?: boolean;
	/** False where nothing can be copied: Copy is left out. */
	copy?: boolean;
	onDownload: () => void;
	onMove: () => void;
	onCopy: () => void;
	onDelete: () => void;
	onClear: () => void;
}) {
	return (
		<div className="fb-bulk" role="toolbar" aria-label="Selected items">
			<span className="fb-bulk-n" aria-live="polite">
				{count} selected
				{folders > 0
					? ` (${folders} ${folders === 1 ? "folder" : "folders"})`
					: ""}
			</span>
			{zip || (count === 1 && folders === 0) ? (
				<Button size="sm" icon="download" onClick={onDownload}>
					{count === 1 && folders === 0 ? "Download" : "Download as zip"}
				</Button>
			) : null}
			{changes ? (
				<>
					<Button
						size="sm"
						icon="arrow-right"
						onClick={onMove}
						disabled={readOnly}
					>
						Move to…
					</Button>
					{copy ? (
						<Button size="sm" icon="copy" onClick={onCopy} disabled={readOnly}>
							Copy to…
						</Button>
					) : null}
					<Button
						size="sm"
						variant="danger"
						icon="trash"
						onClick={onDelete}
						disabled={readOnly}
					>
						Delete
					</Button>
				</>
			) : null}
			<span className="grow" />
			<Tip text="Clear the selection">
				<Button
					size="sm"
					variant="ghost"
					iconOnly
					icon="x"
					aria-label="Clear the selection"
					onClick={onClear}
				/>
			</Tip>
		</div>
	);
}

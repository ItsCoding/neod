import type { FilesDiff, Revision, StackFilesChange } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { FullAccessOnly, useViewLevel } from "@/features/access/FullAccessOnly";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { filesDiffKey } from "@/features/docker/queries";
import { DiffView } from "@/features/docker/stack/DiffView";
import { messageOf } from "@/features/docker/useStacks";
import { diffLines, diffStat, hunks } from "@/features/docker/yaml-tools";
import { formatSize } from "@/features/files/paths";
import { trpcClient } from "@/lib/trpc";

const CHANGE_TEXT: Record<StackFilesChange["change"], string> = {
	A: "added",
	M: "changed",
	D: "deleted",
};

/** What the dialog says about a file it cannot show as text: both sizes, or the one that exists. */
function sizeLine(diff: FilesDiff): string {
	const before = diff.before ? formatSize(diff.before.bytes) : null;
	const after = diff.after ? formatSize(diff.after.bytes) : null;
	const sizes = before && after ? `${before} → ${after}` : (after ?? before);
	return `${diff.binary ? "Binary file" : "Too large to show"}: ${sizes}`;
}

function DiffBody({ diff }: { diff: FilesDiff }) {
	const showable =
		!diff.binary &&
		(diff.before === null || diff.before.text !== null) &&
		(diff.after === null || diff.after.text !== null);
	if (!showable) {
		return <p style={{ fontSize: 13 }}>{sizeLine(diff)}</p>;
	}
	const ops = diffLines(diff.before?.text ?? "", diff.after?.text ?? "");
	const stat = diffStat(ops);
	return (
		<>
			<div className="dkr-diffcap">
				<b>{CHANGE_TEXT[diff.change]}</b>
				<span className="ok-t">+{stat.add}</span>
				<span className="bad-t">−{stat.del}</span>
			</div>
			<DiffView
				hunks={hunks(ops, 3)}
				empty="The text of this file did not change."
			/>
		</>
	);
}

function FileDiffDialog({
	name,
	rev,
	path,
	onClose,
}: {
	name: string;
	rev: number;
	path: string;
	onClose: () => void;
}) {
	// The diff is file content, so it takes the Files gate (a signed-in session): an older login opens the sign-in dialog.
	const retry = useRetryAfterConfirm();
	const diff = useQuery({
		queryKey: filesDiffKey(name, rev, path),
		queryFn: () =>
			retry(() => trpcClient.stacks.filesDiff.query({ name, rev, path })),
		retry: false,
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={path}
			subtitle={`r${rev}`}
			icon="file-text"
			size="lg"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			{diff.isPending ? (
				<Skeleton lines={6} />
			) : diff.isError ? (
				<Banner kind="error" title="Could not read this file">
					{messageOf(diff.error)}
				</Banner>
			) : (
				<DiffBody diff={diff.data} />
			)}
		</Dialog>
	);
}

/**
 * What a deploy did to the stack's files: "Files: 3 changed", expandable to the paths (added, changed or deleted, with
 * the size), each opening that file's diff. A revision whose files were not versioned says why; one from before the
 * feature shows nothing.
 */
export function FilesChangeList({
	name,
	revision,
}: {
	name: string;
	revision: Revision;
}) {
	const [open, setOpen] = useState(false);
	const [path, setPath] = useState<string | null>(null);
	// the paths are listed; a file's differences take full access
	const withheld = useViewLevel("docker");
	const changed = revision.filesChanged;

	if (!revision.filesVersioned || changed === null) {
		return revision.filesNote ? (
			<p className="dkr-files-note">
				{`Files not versioned: ${revision.filesNote}`}
			</p>
		) : null;
	}
	if (changed.total === 0) {
		return <p className="dkr-files-note">Files: none changed</p>;
	}
	const more = changed.total - changed.entries.length;
	return (
		<div className="dkr-fchanges">
			<button
				type="button"
				className="dkr-fchanges-toggle"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<Icon name={open ? "chevron-down" : "chevron-right"} size="xs" />
				{`Files: ${changed.total} changed`}
			</button>
			{open ? (
				<>
					{withheld ? (
						<FullAccessOnly>
							The differences are shown only with full access.
						</FullAccessOnly>
					) : null}
					<ul>
						{changed.entries.map((entry) => (
							<li key={entry.path}>
								<span className={`dkr-fchange is-${entry.change}`}>
									{CHANGE_TEXT[entry.change]}
								</span>
								{withheld ? (
									<span className="mono">{entry.path}</span>
								) : (
									<button
										type="button"
										className="dkr-fchange-path mono"
										onClick={() => setPath(entry.path)}
									>
										{entry.path}
									</button>
								)}
								<span className="dkr-fchange-size">
									{formatSize(entry.bytes)}
								</span>
							</li>
						))}
					</ul>
					{more > 0 ? <p className="dkr-files-note">and {more} more</p> : null}
				</>
			) : null}
			{path !== null ? (
				<FileDiffDialog
					name={name}
					rev={revision.rev}
					path={path}
					onClose={() => setPath(null)}
				/>
			) : null}
		</div>
	);
}

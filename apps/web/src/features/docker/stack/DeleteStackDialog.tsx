import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useStackData } from "@/features/docker/data/queries";
import { formatSize } from "@/features/docker/format";
import {
	isJobFailure,
	JobErrorText,
	JobLog,
	useJob,
} from "@/features/docker/JobLog";
import {
	refreshVolumes,
	stackDetailKey,
	stacksKey,
} from "@/features/docker/queries";
import { BoxLost, useStackFar } from "@/features/docker/stack-box";
import { messageOf, useShownStackId } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

/**
 * Deleting a stack: containers and networks go; volumes only with the tick (default: keep), the project folder only
 * for stacks neo stores itself (inline and git) and only with its own tick. The owner types the name to confirm.
 */
export function DeleteStackDialog({
	name,
	source,
	ownFolder,
	far,
	open,
	onOpenChange,
	onDeleted,
}: {
	name: string;
	source: "inline" | "directory" | "git";
	/** The stack's `ownFolder`: a directory stack whose folder is neo's own (a detached stack) may have it deleted too. */
	ownFolder?: boolean | undefined;
	/** The other box the stack is on. */
	far?:
		| { name: string; removed: boolean; away?: string | undefined }
		| undefined;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onDeleted: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const old = useStackData(name, open && !far).data?.old ?? [];
	const last = old.some((copy) => copy.last);
	// a folder's old copy lies in the project folder, on the system disk
	const heldFolder = old.find(
		(copy) =>
			copy.last && copy.place === "system" && copy.name.startsWith("./"),
	);
	const folderIsNeos = source !== "directory" || ownFolder === true;
	const label = far ? `${name} on ${far.name}` : name;
	// nothing can be done on a removed computer: its containers and volumes stay where they are
	const gone = far?.removed === true;
	const [typed, setTyped] = useState("");
	const [removeVolumes, setRemoveVolumes] = useState(false);
	const [removeProjectDir, setRemoveProjectDir] = useState(false);
	const [jobId, setJobId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { job } = useJob(jobId);
	const failed = isJobFailure(job);
	const running = jobId !== null && job?.state !== "succeeded" && !failed;
	const [announced, setAnnounced] = useState(false);
	const shownId = useShownStackId(name, open);
	// follows the box itself: `far` may be what the list said when the menu was opened
	const live = useStackFar(name);
	const away = gone ? undefined : live ? live.away : far?.away;
	// the job goes on on a box that cannot be heard: the dialog may then be left
	const lost = running && away !== undefined;
	const held = running && !lost;

	if (job?.state === "succeeded" && !announced) {
		setAnnounced(true);
		void queryClient.invalidateQueries({ queryKey: stacksKey });
		refreshVolumes(queryClient);
		queryClient.removeQueries({ queryKey: stackDetailKey(name) });
		toast(`${label} deleted`, {
			kind: "success",
			sub: gone
				? "Only what neod kept of it"
				: removeVolumes
					? "Containers and volumes removed"
					: "Volumes were kept",
		});
		onOpenChange(false);
		onDeleted();
	}

	const start = async () => {
		setBusy(true);
		setError(undefined);
		try {
			const result = await trpcClient.stacks.delete.mutate({
				name,
				...shownId(),
				confirm: typed.trim(),
				removeVolumes,
				removeProjectDir:
					folderIsNeos && !heldFolder ? removeProjectDir : false,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
		} catch (cause) {
			setError(messageOf(cause, "The stack could not be deleted."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (held) return;
				onOpenChange(next);
			}}
			title={`Delete ${label}?`}
			icon="trash"
			tone="bad"
			size="sm"
			persistent={held}
			footer={
				lost ? (
					<Button onClick={() => onOpenChange(false)}>Close</Button>
				) : (
					<>
						<Button disabled={running} onClick={() => onOpenChange(false)}>
							Cancel
						</Button>
						<Button
							variant="danger"
							solid
							disabled={typed.trim() !== name || busy || jobId !== null}
							disabledReason={jobId === null ? away : undefined}
							loading={busy || running}
							onClick={() => void start()}
						>
							Delete stack
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					{gone ? (
						<>
							That computer is not one of your computers any more. neod deletes
							what it keeps of <b>{name}</b>; nothing on that computer is
							removed.
						</>
					) : (
						<>
							This stops and removes the containers of <b>{name}</b>
							{far ? ` on ${far.name}` : ""} and deletes its stored settings,
							environment and public hostnames.
						</>
					)}
				</p>
				{gone ? null : (
					<Checkbox
						name="delete-volumes"
						label="Also delete its volumes"
						desc="This deletes the stack's data and cannot be undone. Bind mounts on the host are never touched."
						checked={removeVolumes}
						onChange={(e) => setRemoveVolumes(e.target.checked)}
					/>
				)}
				{old.length > 0 ? (
					<div>
						<p className="help">
							{removeVolumes && !last
								? "Its old copies are deleted too. One that something else uses is kept, and stays on the list of volumes:"
								: removeProjectDir && folderIsNeos
									? "Its old copies are kept, except those in the project folder. You find them on the list of volumes:"
									: "Its old copies are kept. You find them on the list of volumes:"}
						</p>
						{last ? (
							<p className="help">
								The disk with the data {name} uses now is away, so these may be
								the last copies you can reach. They stay in any case.
							</p>
						) : null}
						<ul className="data-fixed">
							{old.map((copy) => (
								<li key={copy.id}>
									<span className="mono">{copy.name}</span>
									<span className="dim">
										{[
											`on ${copy.placeName}`,
											copy.bytes === null ? null : formatSize(copy.bytes),
											copy.last ? "stays" : null,
											copy.gone
												? "neod does not know this disk any more, so it stays there"
												: null,
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</li>
							))}
						</ul>
					</div>
				) : null}
				{gone ? null : folderIsNeos ? (
					<Checkbox
						name="delete-dir"
						label="Also delete the project folder"
						desc={
							heldFolder
								? `It holds the old copy of ${heldFolder.name}, so it stays while that disk is away.`
								: source === "directory"
									? "The files this stack kept when it was detached from git, in neod's stacks folder. Without the tick they stay, and the name cannot be used for a new stack until you remove them."
									: "The compose file and everything else neod stores for this stack."
						}
						checked={removeProjectDir && !heldFolder}
						disabled={heldFolder !== undefined}
						onChange={(e) => setRemoveProjectDir(e.target.checked)}
					/>
				) : (
					<p className="help">
						The stack's folder is yours: it is never deleted, only the stack's
						containers and settings.
					</p>
				)}
				<div className="field">
					<label className="label" htmlFor="delete-confirm">
						Type <code className="m">{name}</code> to confirm
					</label>
					<input
						id="delete-confirm"
						className="control mono"
						autoComplete="off"
						spellCheck={false}
						placeholder={name}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
					/>
				</div>
				{lost && jobId && far ? (
					<BoxLost box={far.name} jobId={jobId} what="delete" />
				) : null}
				{jobId ? (
					<JobLog
						jobId={jobId}
						title={`Delete log · ${label}`}
						height={160}
						job={job}
						showError={false}
					/>
				) : null}
				{failed ? (
					<Banner kind="error" title="Delete did not finish">
						<JobErrorText
							message={job?.message}
							fallback="The job stopped early."
						/>
					</Banner>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not delete">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

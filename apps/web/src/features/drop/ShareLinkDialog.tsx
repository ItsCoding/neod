import type { DropFreezeStatus, DropLinkCreated } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import {
	checkChoices,
	initialChoices,
	LinkCreatedPanel,
	LinkOptionsFields,
	NoHostnameNote,
	noAddressReason,
} from "./link-options";
import { LINKS_KEY, useDropSettings } from "./queries";

/** How often a copy that goes on in the background is asked about. */
const POLL_MS = 1500;

export interface ShareLinkDialogProps {
	/** The file or folder to share (an absolute path of the files being browsed). */
	path: string;
	name: string;
	isFolder: boolean;
	/** The terminal session whose machine the files are on; without it the host's. */
	session?: string;
	/** The saved server the files are on. */
	server?: string;
	/** The machine the files are on, by its UUID. */
	machine?: string;
	onClose: () => void;
}

/**
 * "Share link" in the Files app: makes a frozen copy of the file (a folder as its zip) in Drop and a download link for it. The
 * copy is a snapshot: later changes to the file are not in the link. A copy over 100 MB goes on in the background with a progress bar.
 */
export function ShareLinkDialog({
	path,
	name,
	isFolder,
	session,
	server,
	machine,
	onClose,
}: ShareLinkDialogProps) {
	const settings = useDropSettings();
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [choices, setChoices] = useState(() => initialChoices(undefined));
	const touched = useRef(false);
	const [formError, setFormError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [progress, setProgress] = useState<{ copied: number; total: number }>();
	const [created, setCreated] = useState<DropLinkCreated>();
	const [skipped, setSkipped] = useState(0);
	const stopped = useRef(false);
	useEffect(
		() => () => {
			stopped.current = true;
		},
		[],
	);
	// The default expiry comes with the settings, unless the person already chose.
	useEffect(() => {
		if (settings.data && !touched.current) {
			setChoices(initialChoices(settings.data));
		}
	}, [settings.data]);

	const finish = (status: DropFreezeStatus & { skipped?: number }) => {
		if (status.state === "done") {
			setCreated(status.created);
			setSkipped(status.skipped ?? 0);
			void queryClient.invalidateQueries({ queryKey: LINKS_KEY });
		}
	};

	/** Follows a copy that goes on in the background until it is done or has failed. */
	const follow = async (jobId: string) => {
		for (;;) {
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			if (stopped.current) return;
			const status = await trpcClient.drop.links.freezeStatus.query({ jobId });
			if (status.state === "running") {
				setProgress({ copied: status.copiedBytes, total: status.totalBytes });
				continue;
			}
			if (status.state === "failed") throw new Error(status.error);
			finish(status);
			return;
		}
	};

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		const checked = checkChoices(choices);
		if (!checked.ok) {
			setFormError(checked.error);
			return;
		}
		setFormError(undefined);
		setError(undefined);
		setBusy(true);
		try {
			const status = await retryAfterConfirm(() =>
				trpcClient.drop.links.shareFromFiles.mutate({
					path,
					...(session ? { session } : {}),
					...(server ? { server } : {}),
					...(machine ? { machine } : {}),
					...checked.options,
				}),
			);
			if (status.state === "running") {
				setProgress({ copied: status.copiedBytes, total: status.totalBytes });
				setSkipped(status.skipped ?? 0);
				await follow(status.jobId);
			} else if (status.state === "failed") {
				throw new Error(status.error);
			} else {
				finish(status);
			}
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Share link"
			subtitle={name}
			icon="link"
			size="md"
			phone="sheet"
			persistent={busy}
			footer={
				created ? (
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				) : (
					<>
						<Button variant="ghost" onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="primary"
							type="submit"
							form="share-link-form"
							loading={busy}
							disabled={busy}
							disabledReason={noHostname ? noAddressReason("links") : undefined}
						>
							Make link
						</Button>
					</>
				)
			}
		>
			{created ? (
				<LinkCreatedPanel
					created={created}
					note={
						skipped > 0
							? `${skipped} ${skipped === 1 ? "link or special file was" : "links and special files were"} left out of the zip.`
							: isFolder
								? "The folder is a zip."
								: undefined
					}
				/>
			) : (
				<form
					id="share-link-form"
					className="drp-form"
					onSubmit={(event) => void submit(event)}
				>
					<p className="muted">
						Drop copies {isFolder ? "this folder as a zip" : "this file"} now.
						The link gives that copy to anyone who has it; later changes are not
						in it.
					</p>
					{noHostname ? <NoHostnameNote what="links" /> : null}
					<LinkOptionsFields
						idPrefix="share"
						choices={choices}
						error={formError}
						onChange={(next) => {
							touched.current = true;
							setChoices(next);
						}}
					/>
					{progress ? (
						<Progress
							value={progress.copied}
							max={Math.max(1, progress.total)}
							label="Copying"
							right={`${formatBytes(progress.copied)} of ${formatBytes(progress.total)}`}
						/>
					) : null}
					{error ? (
						<Banner kind="error" title="No link was made">
							{error}
						</Banner>
					) : null}
				</form>
			)}
		</Dialog>
	);
}

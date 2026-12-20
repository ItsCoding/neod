import type { JobView, OverviewRow } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useJob } from "@/features/docker/JobLog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { overviewKey, runsKey } from "./queries";

/** The messages of the job that mean sudo is the problem: the dialog comes back with the password field. */
const SUDO_TROUBLE = /^sudo (refused the password|needs a password)/;

/**
 * Install the waiting updates in a Debian VM. sudo may ask for a password, and the job finds that out on the VM, so the
 * dialog always offers the field. The password goes to the server once, with the request, and is cleared from here at once;
 * a refusal brings the dialog back with the empty field focused. It is never stored.
 */
export function VmUpgradeDialog({
	row,
	onStarted,
	onClose,
}: {
	row: OverviewRow;
	/** The upgrade is running (sudo accepted): the row shows its log. */
	onStarted: (job: JobView) => void;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [jobId, setJobId] = useState<string | null>(null);
	const [refocus, setRefocus] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const { job } = useJob(jobId);
	const count = Array.isArray(row.updates) ? row.updates.length : 0;

	// Past the sudo step: the run goes on in the row, with its log.
	useEffect(() => {
		if (!job) return;
		const started = job.steps[1]?.state === "done" || job.state === "succeeded";
		if (started) {
			void queryClient.invalidateQueries({ queryKey: overviewKey });
			void queryClient.invalidateQueries({
				queryKey: runsKey("vm", row.ref),
			});
			onStarted(job);
			onClose();
		} else if (job.state === "failed" || job.state === "interrupted") {
			setError(job.message || "The upgrade could not be started.");
			setJobId(null);
			setPassword("");
			if (SUDO_TROUBLE.test(job.message)) setRefocus(true);
		}
	}, [job, onStarted, onClose, queryClient, row.ref]);

	async function install() {
		setBusy(true);
		setError(undefined);
		const given = password;
		// The field is empty from here on; the value lives in this call only.
		setPassword("");
		try {
			const started = await retryAfterConfirm(() =>
				trpcClient.maintenance.vm.upgrade.mutate({
					machineId: row.ref,
					...(given === "" ? {} : { password: given }),
				}),
			);
			setJobId(started.id);
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	const waiting = busy || jobId !== null;

	// The field is disabled while the request is out; it can take the focus once that has been rendered.
	useEffect(() => {
		if (refocus && !waiting) {
			input.current?.focus();
			setRefocus(false);
		}
	}, [refocus, waiting]);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !waiting && onClose()}
			title={`Install ${count} update${count === 1 ? "" : "s"} in ${row.name}`}
			subtitle="apt-get upgrade, started over ssh as a unit in the machine"
			icon="download"
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={waiting}>
						Cancel
					</Button>
					<Button
						variant="primary"
						icon="download"
						loading={waiting}
						disabled={waiting}
						onClick={() => void install()}
					>
						Install
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p>
					neod installs what <b className="mono">apt-get upgrade</b> would. It
					never removes a package, never adds one and never reboots the machine.
					The run goes on in the machine if you close this page.
				</p>
				<Field
					label="sudo password"
					htmlFor="mx-sudo"
					optional
					help="Leave empty if sudo needs no password. Used once for this run, never stored."
				>
					<Input
						id="mx-sudo"
						ref={input}
						type="password"
						autoComplete="off"
						spellCheck={false}
						value={password}
						disabled={waiting}
						onChange={(e) => setPassword(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !waiting) void install();
						}}
					/>
				</Field>
				{jobId !== null ? (
					<p className="help" role="status">
						Checking sudo in {row.name}…
					</p>
				) : null}
				{error ? (
					<Banner kind="error" title="Could not install the updates">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

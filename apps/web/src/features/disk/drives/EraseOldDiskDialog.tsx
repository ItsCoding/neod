import {
	type Drive,
	driveLayoutDigest,
	ERASE_METHOD_TEXT,
	EraseMethod,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { isJobFailure, useJob } from "@/features/docker/JobLog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { isJobFinal } from "@/lib/use-watch-job";
import { formatSize } from "../format";
import { deviceName, driveTitle } from "./format";
import { DRIVES_KEY } from "./queries";

/** The first word of each method as a sentence: "Secure discard of every block". */
const sentence = (text: string): string =>
	`${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** An NVMe drive formatting itself: the one erase the drive's own firmware carries out. */
const isDriveFormat = (method: EraseMethod): boolean =>
	method.startsWith("nvme-format-");

/**
 * Erases the old system disk after a system move. It says what goes (model, size, serial), that the way back ends, the methods that
 * will be tried in order (the helper's plan: an NVMe drive's own format where it offers one, zeros as the last resort, and why a
 * stronger one is not on the list), and asks for the device name typed by hand and the sign-in confirmation. The job then runs for as
 * long as the disk needs (a format takes minutes, a zero fill of a big disk hours); the dialog shows its progress and, at the
 * end, the method that worked.
 */
export function EraseOldDiskDialog({
	drive,
	onClose,
}: {
	drive: Drive;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const device = deviceName(drive.path);
	const names = {
		driveId: drive.id,
		serial: drive.serial ?? "",
		tableId: drive.tableId ?? "",
	};
	const plan = useQuery({
		queryKey: ["disk", "systemMove", "plan", names],
		queryFn: () => trpcClient.disk.systemMove.plan.query(names),
		retry: false,
	});
	// What the owner sees when the dialog opens: the server refuses when the drive has changed since.
	const [seen] = useState(() => driveLayoutDigest(drive));
	const [typed, setTyped] = useState("");
	const [starting, setStarting] = useState(false);
	const [error, setError] = useState<string>();
	const [jobId, setJobId] = useState<string | null>(null);
	const { job, linkError } = useJob(jobId, {
		invalidate: [DRIVES_KEY, ["attention"]],
	});
	const running = jobId !== null && !isJobFinal(job);
	const failed = isJobFailure(job);
	const done = job?.state === "succeeded";
	const busy = starting || running;
	const ready = typed.trim() === device && plan.isSuccess;
	const method = EraseMethod.safeParse(job?.result?.method);

	const start = async () => {
		if (!ready || busy) return;
		setStarting(true);
		setError(undefined);
		try {
			const started = await retryAfterConfirm(
				() =>
					trpcClient.disk.systemMove.erase.mutate({
						...names,
						expect: seen,
						confirm: typed.trim(),
					}),
				{
					summary: [
						`Erase the old system disk ${deviceName(drive.path)} (${driveTitle(drive)})`,
					],
				},
			);
			setJobId(started.jobId);
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		} finally {
			setStarting(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title="Erase the old system disk"
			subtitle={driveTitle(drive)}
			icon="alert-triangle"
			tone="bad"
			size="md"
			closeDisabled={busy}
			footer={
				done || failed ? (
					<Button onClick={onClose}>Close</Button>
				) : (
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="danger"
							solid
							disabled={!ready}
							loading={busy}
							onClick={() => void start()}
						>
							Erase the disk
						</Button>
					</>
				)
			}
		>
			<div className="flex flex-col gap-4">
				{jobId === null ? (
					<>
						<Banner kind="warn" title="Everything on it is erased for good">
							<ul
								aria-label="What is erased"
								style={{ margin: 0, paddingLeft: 18 }}
							>
								<li>
									{driveTitle(drive)}, {formatSize(drive.sizeBytes)}
									{drive.serial ? `, serial ${drive.serial}` : ""}
								</li>
								<li>
									The way back ends: the system can not be started from this
									disk again.
								</li>
							</ul>
						</Banner>
						{plan.isPending ? (
							<p className="dim t12">Asking the drive what it can do…</p>
						) : plan.isLoadingError ? (
							<Banner kind="error" title="This disk cannot be erased now">
								{errorText(plan.error)}
							</Banner>
						) : (
							<div data-testid="erase-plan">
								<p className="t12">
									neod tries these in this order and stops at the first one that
									works:
								</p>
								<ol
									aria-label="Methods that will be tried"
									style={{
										margin: "4px 0 0",
										paddingLeft: 20,
										listStyleType: "decimal",
									}}
								>
									{plan.data.methods.map((m) => (
										<li key={m}>{sentence(ERASE_METHOD_TEXT[m])}</li>
									))}
								</ol>
								{plan.data.note ? (
									<p className="dim t12 mt8">{plan.data.note}</p>
								) : null}
								{plan.data.methods.some(isDriveFormat) ? (
									<p className="dim t12 mt8">
										neod has not tried the drive's own format on a real drive
										yet. If the power fails while a drive formats, it can refuse
										reading and writing until a format has finished: run the
										erase again. If neod no longer offers the drive, look up the
										name that carries its serial number (
										<code>lsblk -o NAME,SERIAL</code>) and run{" "}
										<code>sudo nvme format /dev/NAME --ses=1</code> on the host,
										without <code>--force</code>.
									</p>
								) : null}
								<p className="dim t12 mt8">
									Zeros alone leave what an SSD has set aside (remapped blocks)
									untouched. If you give the disk away, destroy it.
								</p>
							</div>
						)}
						<Field
							label={`Type ${device} to confirm`}
							htmlFor="erase-typed"
							help="The name of the drive, as it is listed on the card."
						>
							<Input
								id="erase-typed"
								mono
								value={typed}
								placeholder={device}
								autoComplete="off"
								spellCheck={false}
								disabled={busy}
								onChange={(event) => setTyped(event.target.value)}
							/>
						</Field>
						{error ? (
							<Banner kind="error" title="Not erased">
								{error}
							</Banner>
						) : null}
					</>
				) : (
					<div aria-live="polite">
						<Progress
							value={job?.progress ?? 0}
							ariaLabel="Erasing the old system disk"
							label={failed ? "Not erased" : done ? "Erased" : "Erasing"}
							right={
								job?.progress == null ? "" : `${Math.round(job.progress)} %`
							}
							indeterminate={running && job?.progress == null}
							{...(failed ? { kind: "bad" as const } : {})}
						/>
						<p className="t12 mt8">{linkError ?? job?.message ?? "Starting"}</p>
						{done ? (
							<Banner kind="success" title="The old system disk is erased">
								{method.success
									? `Erased with ${ERASE_METHOD_TEXT[method.data]}. `
									: ""}
								You can now format it.
							</Banner>
						) : null}
						{failed ? (
							<Banner kind="error" title="The old system disk was not erased">
								{job?.message}. Nothing was recorded; you can try again.
							</Banner>
						) : null}
					</div>
				)}
			</div>
		</Dialog>
	);
}

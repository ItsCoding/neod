import {
	DRIVE_ALIGN_BYTES,
	DRIVE_PART_MIN_BYTES,
	DRIVE_PARTS_MAX,
	type Drive,
	type DriveFs,
	driveLayoutDigest,
	partitionFit,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { formatSize } from "../format";
import { type DriveRunner, FS_NAME, formatsOf } from "./actions";
import {
	erasedLines,
	FsSelect,
	LABEL_HELP,
	labelProblem,
} from "./FormatDialog";
import { confirmPhrase, deviceName, driveTitle } from "./format";

interface Row {
	/** Gigabytes as typed (decimal, like every size on the page); the last row takes what is left. */
	gb: string;
	fs: DriveFs;
	label: string;
}

const GB = 1e9;

/** A typed number of gigabytes as bytes in whole MiB; null when it is not a number above zero. */
export function bytesOfGb(text: string): number | null {
	const gb = Number(text.replace(",", "."));
	if (!Number.isFinite(gb) || gb <= 0) return null;
	return Math.round((gb * GB) / DRIVE_ALIGN_BYTES) * DRIVE_ALIGN_BYTES;
}

/**
 * Make a new table of one to four partitions on a drive and a file system on each: sizes of all but the last; the last takes the
 * rest. Everything on the drive is erased: the device name is typed by hand and the sign-in is asked for when the owner presses
 * the button. The helper checks that the sizes fit and judges the drive again as root.
 */
export function PartitionDialog({
	drive,
	formats,
	runner,
	onClose,
}: {
	drive: Drive;
	formats: readonly DriveFs[] | undefined;
	runner: DriveRunner;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const available = formatsOf(formats);
	const device = deviceName(drive.path);
	const { phrase, help } = confirmPhrase(drive);
	const firstFs: DriveFs =
		drive.removable && available.includes("exfat") ? "exfat" : "ext4";
	const [rows, setRows] = useState<Row[]>([
		{ gb: "", fs: firstFs, label: "" },
		{ gb: "", fs: firstFs, label: "" },
	]);
	// What the owner sees when the dialog opens: the helper refuses when the drive has changed since (a swapped card of the same size).
	const [seen] = useState(() => driveLayoutDigest(drive));
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const setRow = (index: number, patch: Partial<Row>) =>
		setRows((all) => all.map((r, i) => (i === index ? { ...r, ...patch } : r)));

	// All rows but the last have a size; the last is "the rest".
	const sizes = rows.slice(0, -1).map((r) => bytesOfGb(r.gb));
	const sizeProblems = sizes.map((size) =>
		size === null
			? "Enter a size in GB"
			: size < DRIVE_PART_MIN_BYTES
				? `At least ${formatSize(DRIVE_PART_MIN_BYTES)}`
				: undefined,
	);
	const fit =
		sizes.every((s) => s !== null) && sizeProblems.every((p) => p === undefined)
			? partitionFit(drive.sizeBytes, [
					...sizes.map((sizeBytes) => ({ sizeBytes: sizeBytes as number })),
					{ sizeBytes: "rest" as const },
				])
			: null;
	const labelProblems = rows.map((r) => labelProblem(r.fs, r.label));
	const ready =
		fit?.ok === true &&
		labelProblems.every((p) => p === undefined) &&
		typed.trim() === phrase;

	const submit = async () => {
		if (!ready || busy || fit?.ok !== true) return;
		setBusy(true);
		setError(undefined);
		// The busy toast belongs to one attempt: it is taken away when the server asks for the sign-in (see FormatDialog).
		const attempt = async () => {
			const handle = toast(`Partitioning ${device}…`, { kind: "busy" });
			try {
				const made = await trpcClient.disk.drive.partition.mutate({
					driveId: drive.id,
					expect: seen,
					table: "gpt",
					parts: rows.map((r, i) => ({
						sizeBytes:
							i === rows.length - 1 ? ("rest" as const) : (sizes[i] as number),
						fs: r.fs,
						label: r.label,
					})),
					confirm: typed.trim(),
				});
				handle.update(`Partitioned ${device} into ${rows.length} partitions`, {
					kind: "success",
					duration: 4000,
				});
				return made;
			} catch (cause) {
				handle.dismiss();
				throw cause;
			}
		};
		try {
			await retryAfterConfirm(attempt, {
				summary: [
					`Erase ${device} and divide it into ${rows.length} partitions`,
				],
			});
			await runner.refresh();
			onClose();
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			await runner.refresh();
		} finally {
			setBusy(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={`Partition ${device}`}
			subtitle={driveTitle(drive)}
			icon="alert-triangle"
			tone="bad"
			size="lg"
			closeDisabled={busy}
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						disabled={!ready}
						loading={busy}
						onClick={() => void submit()}
					>
						Partition
					</Button>
				</>
			}
		>
			<div className="flex flex-col gap-4">
				<Banner kind="warn" title="Everything on the drive is erased">
					<ul
						aria-label="What is erased"
						style={{ margin: 0, paddingLeft: 18 }}
					>
						{erasedLines(drive).map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
					<p className="t12 mt8">
						The drive gets a new GPT table with {rows.length}{" "}
						{rows.length === 1 ? "partition" : "partitions"} of the sizes below.
					</p>
				</Banner>
				<ol className="dsk-parts" aria-label="Partitions">
					{rows.map((row, i) => {
						const last = i === rows.length - 1;
						return (
							// biome-ignore lint/suspicious/noArrayIndexKey: the rows have no identity but their place
							<li key={i} className="dsk-part">
								<b className="dsk-part-n">Partition {i + 1}</b>
								<Field
									label="Size"
									htmlFor={`part-size-${i}`}
									error={last ? undefined : attempted(row.gb, sizeProblems[i])}
									help={
										last
											? `The rest: ${fit?.ok ? formatSize(fit.sizes[i] ?? 0) : "what the others leave"}`
											: "In GB"
									}
								>
									<Input
										id={`part-size-${i}`}
										inputMode="decimal"
										value={last ? "" : row.gb}
										placeholder={last ? "The rest" : "e.g. 16"}
										disabled={last || busy}
										suffix={last ? undefined : "GB"}
										autoComplete="off"
										onChange={(event) => setRow(i, { gb: event.target.value })}
									/>
								</Field>
								<Field label="File system" htmlFor={`part-fs-${i}`}>
									<FsSelect
										id={`part-fs-${i}`}
										value={row.fs}
										formats={available}
										onChange={(fs) => setRow(i, { fs })}
										disabled={busy}
									/>
								</Field>
								<Field
									label="Label"
									htmlFor={`part-label-${i}`}
									optional
									error={labelProblems[i]}
								>
									<Input
										id={`part-label-${i}`}
										value={row.label}
										maxLength={32}
										autoComplete="off"
										spellCheck={false}
										disabled={busy}
										invalid={labelProblems[i] !== undefined}
										onChange={(event) =>
											setRow(i, { label: event.target.value })
										}
									/>
								</Field>
								{rows.length > 1 && last ? (
									<Button
										size="sm"
										variant="ghost"
										disabled={busy}
										onClick={() => setRows((all) => all.slice(0, -1))}
									>
										Remove partition {i + 1}
									</Button>
								) : null}
							</li>
						);
					})}
				</ol>
				<p className="dim t12">{LABEL_HELP}</p>
				{rows.length < DRIVE_PARTS_MAX ? (
					<div>
						<Button
							size="sm"
							icon="plus"
							disabled={busy}
							onClick={() =>
								setRows((all) => [...all, { gb: "", fs: firstFs, label: "" }])
							}
						>
							Add a partition
						</Button>
					</div>
				) : null}
				{fit && !fit.ok ? (
					<Banner kind="error" title="The sizes do not fit">
						{fit.reason}. The drive holds {formatSize(drive.sizeBytes)}.
					</Banner>
				) : null}
				{fit?.ok ? (
					<p className="dim t12" data-testid="part-summary">
						{rows
							.map(
								(r, i) => `${FS_NAME[r.fs]} ${formatSize(fit.sizes[i] ?? 0)}`,
							)
							.join(" · ")}
					</p>
				) : null}
				<Field
					label={`Type ${phrase} to confirm`}
					htmlFor="part-typed"
					help={help}
				>
					<Input
						id="part-typed"
						mono
						value={typed}
						placeholder={phrase}
						autoComplete="off"
						spellCheck={false}
						disabled={busy}
						onChange={(event) => setTyped(event.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Not partitioned">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/** A size problem is only shown once something was typed (an empty field is not an error yet). */
const attempted = (text: string, problem: string | undefined) =>
	text.trim() === "" ? undefined : problem;

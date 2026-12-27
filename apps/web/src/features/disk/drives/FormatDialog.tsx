import {
	type Drive,
	type DriveFs,
	DriveLabel,
	type DrivePartition,
	driveLabelProblem,
	driveLayoutDigest,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { formatSize } from "../format";
import {
	type DriveRunner,
	FS_HELP,
	FS_NAME,
	FS_PACKAGE,
	formatsOf,
} from "./actions";
import { confirmPhrase, deviceName, driveTitle, partitionName } from "./format";

const ALL_FS: readonly DriveFs[] = ["ext4", "exfat", "vfat"];

/** What the label may hold, for the help line under the field. */
export const LABEL_HELP =
	"Letters, digits, dot, dash and underscore. Can be empty. FAT32 labels have no dot.";

/** The message under a label field, or undefined when the label is fine for the file system. */
export function labelProblem(fs: DriveFs, label: string): string | undefined {
	if (!DriveLabel.safeParse(label).success)
		return label.length > 16
			? "The label is too long"
			: "Use letters, digits, dot, dash and underscore only";
	return driveLabelProblem(fs, label) ?? undefined;
}

/** The file system choice: the ones the host can make are offered; the others are named once, with the package that gives them. */
export function FsSelect({
	id,
	value,
	formats,
	onChange,
	disabled,
}: {
	id: string;
	value: DriveFs;
	formats: readonly DriveFs[];
	onChange: (fs: DriveFs) => void;
	disabled?: boolean;
}) {
	const missing = ALL_FS.filter((fs) => !formats.includes(fs));
	return (
		<>
			<Select
				id={id}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value as DriveFs)}
				options={formats.map((fs) => ({
					value: fs,
					label: `${FS_NAME[fs]}: ${FS_HELP[fs]}`,
				}))}
			/>
			{missing.length > 0 ? (
				<p className="dim t12 mt8" data-testid="fs-missing">
					{missing.map((fs) => FS_NAME[fs]).join(" and ")}{" "}
					{missing.length === 1 ? "is" : "are"} not available: this host has no{" "}
					{missing.map((fs) => FS_PACKAGE[fs]).join(" or ")}. Install{" "}
					{missing.length === 1 ? "it" : "them"} on the host (apt-get install{" "}
					{missing.map((fs) => FS_PACKAGE[fs]).join(" ")}).
				</p>
			) : null}
		</>
	);
}

/** What goes away, one line per partition, for the summary above the typed name. */
export function erasedLines(drive: Drive, target?: DrivePartition): string[] {
	const parts = target ? [target] : drive.partitions;
	if (parts.length === 0) return ["Nothing is on it now."];
	return parts.map(
		(p) =>
			`${partitionName(p)}${p.label ? ` ${p.label}` : ""}: ${p.fsType ?? "no file system"}, ${formatSize(p.sizeBytes)}`,
	);
}

/**
 * Format a whole drive (`target` undefined: the partition table goes too) or one partition. Needs the device name typed by hand and
 * the sign-in confirmation (asked when the owner presses the button); the helper judges the drive again as root.
 */
export function FormatDialog({
	drive,
	target,
	formats,
	runner,
	onClose,
}: {
	drive: Drive;
	target?: DrivePartition;
	formats: readonly DriveFs[] | undefined;
	runner: DriveRunner;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const available = formatsOf(formats);
	const path = target?.path ?? drive.path;
	const device = deviceName(drive.path);
	const { phrase, help } = confirmPhrase(drive);
	const [fs, setFs] = useState<DriveFs>(
		drive.removable && available.includes("exfat") ? "exfat" : "ext4",
	);
	// What the owner sees when the dialog opens: the helper refuses when the drive has changed since (a swapped card of the same size).
	const [seen] = useState(() => driveLayoutDigest(drive));
	const [label, setLabel] = useState("");
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const problem = labelProblem(fs, label);
	const ready = problem === undefined && typed.trim() === phrase;

	const submit = async () => {
		if (!ready || busy) return;
		setBusy(true);
		setError(undefined);
		// The busy toast belongs to one attempt: when the server asks for the sign-in it is taken away, so it never covers the
		// dialog that asks for the password (on a phone it would sit on the Confirm button).
		const attempt = async () => {
			const handle = toast(`Formatting ${deviceName(path)}…`, {
				kind: "busy",
			});
			try {
				const made = await trpcClient.disk.drive.format.mutate({
					target: path,
					driveId: drive.id,
					expect: seen,
					fs,
					label,
					confirm: typed.trim(),
				});
				handle.update(
					`Formatted ${deviceName(path)} as ${FS_NAME[fs]}${label ? ` (${label})` : ""}`,
					{ kind: "success", duration: 4000 },
				);
				return made;
			} catch (cause) {
				handle.dismiss();
				throw cause;
			}
		};
		try {
			await retryAfterConfirm(attempt, {
				summary: [
					`Erase ${deviceName(path)} and make an ${FS_NAME[fs]} file system on it`,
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
			title={`Format ${deviceName(path)}`}
			subtitle={
				target ? `A partition of ${driveTitle(drive)}` : driveTitle(drive)
			}
			icon="alert-triangle"
			tone="bad"
			size="md"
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
						Format
					</Button>
				</>
			}
		>
			<div className="flex flex-col gap-4">
				<Banner kind="warn" title="Everything on it is erased">
					<ul
						aria-label="What is erased"
						style={{ margin: 0, paddingLeft: 18 }}
					>
						{erasedLines(drive, target).map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
					{target ? null : (
						<p className="t12 mt8">The partition table is erased too.</p>
					)}
				</Banner>
				<Field label="File system" htmlFor="format-fs">
					<FsSelect
						id="format-fs"
						value={fs}
						formats={available}
						onChange={setFs}
						disabled={busy}
					/>
				</Field>
				<Field
					label="Label"
					htmlFor="format-label"
					optional
					error={problem}
					help={problem ? undefined : LABEL_HELP}
				>
					<Input
						id="format-label"
						value={label}
						maxLength={32}
						autoComplete="off"
						spellCheck={false}
						disabled={busy}
						invalid={problem !== undefined}
						onChange={(event) => setLabel(event.target.value)}
					/>
				</Field>
				<Field
					label={`Type ${phrase} to confirm`}
					htmlFor="format-typed"
					help={help}
				>
					<Input
						id="format-typed"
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
					<Banner kind="error" title="Not formatted">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

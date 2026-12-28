import {
	BackupFolder,
	type BackupTarget,
	isVmDiskPool,
	type MountName,
	type RetentionPolicy,
	type VmDestinationView,
	WEEKDAYS,
	type Weekday,
} from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input, Select } from "@/components/ui/fields";
import { useMachineDetail } from "@/features/machines/detail/queries";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";

export const backupsKey = ["backups", "list"] as const;
export const defaultsKey = ["backups", "defaults"] as const;

export const destinationKey = ["backups", "destination"] as const;

/** Where a new VM backup or export goes (spec section 5): the repository, the plain folder, or nowhere with the reason. */
export function useVmDestination() {
	return useQuery({
		queryKey: destinationKey,
		queryFn: (): Promise<VmDestinationView> =>
			trpcClient.backups.destination.query(),
	});
}

/** True when the machine's own share and folder are what a backup uses (the plain folder route). While the answer is unknown, false. */
export const usesFolder = (destination: VmDestinationView | undefined) =>
	destination?.kind === "folder";

/**
 * How a machine's disks are backed up, in the words of the route it takes: read where they lie into the repository (also on
 * another box), or copied first (a plain folder, a paused machine or one with snapshots of its own, a disk that is not a
 * qcow2 image in neod's machine storage, or when that cannot be told).
 */
export function MachineCopyNote({
	name,
	title,
}: {
	name: string;
	title: string;
}) {
	const destination = useVmDestination();
	const detail = useMachineDetail(name);
	// no words before the route is known: one sentence would be replaced by the other under the reader's eyes
	if (destination.isPending || detail.isPending) return null;
	const machine = detail.data;
	// the same rules as the server's route, as far as the machine's detail tells them
	const inPlace =
		destination.data?.kind === "repository" &&
		!!machine &&
		(machine.state === "stopped" ||
			(machine.state === "running" && machine.snapshotCount === 0)) &&
		machine.disks.every(
			(d) => d.readonly || (d.format === "qcow2" && isVmDiskPool(d.pool)),
		);
	return (
		<Banner kind="info" title={title}>
			{inPlace
				? `neod reads its disks in place and sends them to the encrypted repository. The computer it runs on needs room only for what the machine writes during the backup.${machine?.state === "running" ? " A machine with a disk on a base image is copied first instead, and needs room for the copy." : ""} The copy is crash-consistent, like pulling the plug: unsaved data in the guest's memory is not in it, and the file system may be checked at the next boot.`
				: "While it runs, the guest is not frozen: the backup is crash-consistent, like pulling the plug. Unsaved data in the guest's memory is missing from it, and the filesystem may need a check when a restored copy boots. Disks are copied one after the other: with more than one disk each is as of its own moment. Shut the machine down, or leave the other disks out, for one point in time."}
		</Banner>
	);
}

/** The reason of a save button that has to wait for a share. */
export const NO_SHARE_REASON = "Add a NAS share for backups first.";

/**
 * Says where VM backups and exports go: encrypted in the repository (the share and folder of the schedule are not used then), as
 * plain folders (not encrypted: the repository is not set up), or nowhere (with the reason). The one-time notice that they moved from
 * the folder to the repository carries a button that clears it from Home.
 */
export function VmDestinationNote() {
	const destination = useVmDestination();
	const queryClient = useQueryClient();
	const seen = useMutation({
		mutationFn: () => trpcClient.backups.destinationSeen.mutate(),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: destinationKey }),
	});
	const d = destination.data;
	if (!d) return null;
	return (
		<div className="stack-8">
			{d.kind === "repository" ? (
				<Banner kind="info" title="Backups go to the encrypted repository">
					Machine backups and exports are saved encrypted in the backup
					repository on the share {d.mount} (Backups, Docker). The share and
					folder of a machine&apos;s schedule are not used.
				</Banner>
			) : d.kind === "folder" ? (
				<Banner kind="warn" title="Backups are not encrypted">
					Machine backups and exports are saved as plain folders on the NAS
					share. Set up the backup repository (Backups, Docker stacks) to
					encrypt them.
				</Banner>
			) : (
				<Banner kind="error" title="Backups cannot run now">
					{d.reason}
				</Banner>
			)}
			{d.moved ? (
				<Banner
					kind="warn"
					title="Backups moved to the repository"
					action={
						<Button
							size="sm"
							disabled={seen.isPending}
							onClick={() => seen.mutate()}
						>
							Got it
						</Button>
					}
				>
					They used to be plain folders; from now on they are saved encrypted in
					the repository on {d.moved.mount}. The old folders stay on the share
					(Backups lists them under Unencrypted copies).
				</Banner>
			) : null}
		</div>
	);
}

/** How often the list of shares is read again while there is none for backups: the owner adds one in another window and comes back. */
const SHARE_WATCH_MS = 5000;

/**
 * Shares meant for backups (Disk > NAS shares sets the purpose). While there is none the list is read again every few seconds and
 * when the window gets the focus back, so a share that was just added shows up here without a reload.
 */
export function useBackupShares() {
	const key = ["storage", "mounts"];
	// The poll runs only while the page is in front (design rule 4).
	const front = useRefetchOnFront(key);
	return useQuery({
		queryKey: key,
		queryFn: () => trpcClient.storage.mounts.list.query(),
		select: (mounts) =>
			mounts.filter((m) => m.purposes.includes("backups")).map((m) => m.spec),
		refetchInterval: (query) =>
			front &&
			!(query.state.data ?? []).some((m) => m.purposes.includes("backups"))
				? SHARE_WATCH_MS
				: false,
		refetchOnWindowFocus: "always",
	});
}

/** Where "Add a NAS share" leads: Disk, NAS shares. */
export const NAS_SHARES_HREF = "/disk/nas";

/**
 * What every backup form says while no share is set up for backups: what is missing, with the button that goes to fix it.
 * The form below it is off until a share exists; this banner goes when one appears.
 */
export function NoBackupShare() {
	const go = useGo();
	return (
		<Banner
			kind="warn"
			title="No NAS share for backups yet"
			action={
				<Button size="sm" icon="plus" onClick={() => go(NAS_SHARES_HREF)}>
					Add a NAS share
				</Button>
			}
		>
			Add a NAS share in Disk and tick “Backups” for it. This page notices it
			when it is there.
		</Banner>
	);
}

/** The fields of a backup form: off, as one group, while there is nothing to save them to. */
export function FormFields({
	disabled,
	children,
}: {
	disabled: boolean;
	children: ReactNode;
}) {
	return (
		<fieldset
			disabled={disabled}
			style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
		>
			<div className="stack-16">{children}</div>
		</fieldset>
	);
}

export const SHARE_NOTE =
	"Backups hold the machines' disks and, with the UEFI and TPM state, their sealed keys. Keep the share restricted to the host.";

export const FIRMWARE_WARNING =
	"Without it, anyone who can read the NAS share can read this machine's TPM secrets. Keep the share restricted to the host.";

export const FOLDER_HINT =
	"Use a folder below the share, for example neo-backups/vms (letters, digits, . _ - and / only).";

export const folderError = (folder: string): string | undefined =>
	BackupFolder.safeParse(folder).success ? undefined : FOLDER_HINT;

const CONSISTENCY_TEXT = {
	"agent-frozen": "frozen through the guest agent",
	"crash-consistent": "crash-consistent",
	"per-disk": "each disk at its own moment",
	stopped: "stopped",
} as const;

/** How the copy relates to the guest's state, in words. */
export function ConsistencyBadge({ value }: { value: string | null }) {
	if (!value) return <span className="dim">—</span>;
	const text = CONSISTENCY_TEXT[value as keyof typeof CONSISTENCY_TEXT];
	return (
		<Badge
			kind={
				value === "crash-consistent" || value === "per-disk"
					? "warn"
					: "neutral"
			}
		>
			{text ?? value}
		</Badge>
	);
}

export const DAY_LABEL: Record<Weekday, string> = {
	mon: "Mon",
	tue: "Tue",
	wed: "Wed",
	thu: "Thu",
	fri: "Fri",
	sat: "Sat",
	sun: "Sun",
};

/** Share and folder of a backup target. `shares` are the shares meant for backups. */
export function TargetFields({
	idPrefix,
	shares,
	value,
	onChange,
	attempted,
}: {
	idPrefix: string;
	shares: readonly { name: string }[];
	value: { mount: string; folder: string };
	onChange: (next: { mount: string; folder: string }) => void;
	attempted?: boolean;
}) {
	return (
		<div className="grid grid-2">
			<Field label="Share" htmlFor={`${idPrefix}-share`}>
				<Select
					id={`${idPrefix}-share`}
					value={value.mount}
					onChange={(event) =>
						onChange({ ...value, mount: event.target.value })
					}
					options={[
						...(value.mount === ""
							? [{ value: "", label: "Choose a share", disabled: true }]
							: []),
						// a share that is not there any more stays visible, but cannot be chosen again
						...(value.mount !== "" &&
						!shares.some((s) => s.name === value.mount)
							? [
									{
										value: value.mount,
										label: `${value.mount} (not available)`,
										disabled: true,
									},
								]
							: []),
						...shares.map((s) => ({ value: s.name, label: s.name })),
					]}
				/>
			</Field>
			<Field
				label="Folder"
				htmlFor={`${idPrefix}-folder`}
				error={attempted ? folderError(value.folder) : undefined}
			>
				<Input
					id={`${idPrefix}-folder`}
					mono
					value={value.folder}
					invalid={Boolean(attempted && folderError(value.folder))}
					onChange={(event) =>
						onChange({ ...value, folder: event.target.value.trim() })
					}
				/>
			</Field>
		</div>
	);
}

/** Days of the week; none ticked means every day. */
export function DaysField({
	days,
	onChange,
}: {
	days: Weekday[];
	onChange: (days: Weekday[]) => void;
}) {
	return (
		<Field label="Days" help={days.length === 0 ? "Every day." : undefined}>
			<div className="row wrap-f g12">
				{WEEKDAYS.map((day) => (
					<Checkbox
						key={day}
						label={DAY_LABEL[day]}
						checked={days.includes(day)}
						onChange={(event) =>
							onChange(
								event.target.checked
									? WEEKDAYS.filter((d) => d === day || days.includes(d))
									: days.filter((d) => d !== day),
							)
						}
					/>
				))}
			</div>
		</Field>
	);
}

const RETENTION_FIELDS: { key: keyof RetentionPolicy; label: string }[] = [
	{ key: "daily", label: "Daily" },
	{ key: "weekly", label: "Weekly" },
	{ key: "monthly", label: "Monthly" },
];

/** How many daily, weekly and monthly backups to keep. The newest good backup is always kept. */
export function RetentionFields({
	idPrefix,
	value,
	onChange,
}: {
	idPrefix: string;
	value: RetentionPolicy;
	onChange: (next: RetentionPolicy) => void;
}) {
	return (
		<div className="stack-6">
			<div className="grid grid-3 grid-fields">
				{RETENTION_FIELDS.map(({ key, label }) => (
					<Field key={key} label={label} htmlFor={`${idPrefix}-${key}`}>
						<Input
							id={`${idPrefix}-${key}`}
							type="number"
							min={0}
							max={key === "weekly" ? 52 : 60}
							value={value[key]}
							onChange={(event) =>
								onChange({
									...value,
									[key]: Math.max(
										0,
										Math.trunc(Number(event.target.value) || 0),
									),
								})
							}
						/>
					</Field>
				))}
			</div>
			<p className="bk-help">
				These count scheduled backups only. Backups you start yourself do not
				count and never push one out. By default such a backup stays as long as
				the longest of these numbers reaches, so lowering them can remove older
				ones.
			</p>
		</div>
	);
}

export const targetOf = (
	value: { mount: string; folder: string } | null,
): BackupTarget | null =>
	value && value.mount !== "" && !folderError(value.folder)
		? { mount: value.mount as MountName, folder: value.folder }
		: null;

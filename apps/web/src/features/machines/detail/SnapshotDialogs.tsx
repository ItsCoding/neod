import { type MachineDetail, type Snapshot, SnapshotName } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Textarea } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import {
	detailKey,
	messageOf,
	useFeatureIds,
} from "@/features/machines/detail/queries";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { usePower } from "../useMachines";

export const snapshotsKey = (name: string) =>
	["machines", "snapshots", name] as const;

/** `<yyyy-mm-dd>-HHMM` in the host's time zone: a valid snapshot name (lowercase, digits, dashes). */
export function snapshotStamp(at: number, timeZone?: string): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(new Date(at))
			.map((p) => [p.type, p.value]),
	);
	return `${parts.year}-${parts.month}-${parts.day}-${parts.hour}${parts.minute}`;
}

/** The first problem with a snapshot name, in words, or null. */
export function snapshotNameProblem(
	name: string,
	existing: string[],
): string | null {
	if (name === "") return "Give the snapshot a name.";
	if (existing.includes(name)) return "A snapshot with this name exists.";
	if (!SnapshotName.safeParse(name).success)
		return "Use lowercase letters, digits, dots, dashes and underscores (at most 63), starting with a letter or digit.";
	return null;
}

function useRefresh(machine: string) {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: snapshotsKey(machine) }),
			queryClient.invalidateQueries({ queryKey: detailKey(machine) }),
		]);
}

/** Take a snapshot. A running machine is snapshotted live; when the host cannot do that the reason is shown instead. */
export function TakeSnapshotDialog({
	machine,
	existing,
	onClose,
}: {
	machine: MachineDetail;
	existing: string[];
	onClose: () => void;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const refresh = useRefresh(machine.name);
	const toast = useToast();
	const power = usePower();
	const opId = useRef(crypto.randomUUID());
	// The default follows the host time zone once it is known, until the owner types a name of their own.
	const [openedAt] = useState(() => Date.now());
	const [typed, setTyped] = useState<string | null>(null);
	const name = typed ?? snapshotStamp(openedAt, timeZone);
	const [description, setDescription] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [touched, setTouched] = useState(false);

	const running = machine.state === "running" || machine.state === "paused";
	const allowance = running
		? machine.snapshots.live
		: machine.snapshots.offline;
	// Internal snapshots of a running machine always carry the RAM. External ones leave the choice to the owner when
	// the host allows it (`machines.memory-snapshots`) and the machine can save its RAM; otherwise they are disk-only.
	const features = useFeatureIds().data ?? [];
	const external = machine.snapshots.strategy === "external";
	const memoryChoice =
		running &&
		external &&
		machine.snapshots.live.memoryOptional === true &&
		features.includes("machines.memory-snapshots");
	const [withMemory, setWithMemory] = useState(true);
	const memory = running
		? external
			? memoryChoice && withMemory
			: machine.snapshots.live.includesMemory
		: false;
	const problem = snapshotNameProblem(name.trim(), existing);
	const warnings = machine.snapshots.warnings;

	async function take() {
		setTouched(true);
		if (problem) return;
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.snapshots.create.mutate({
				name: machine.name,
				snapshot: name.trim(),
				description: description.trim(),
				memory,
				opId: opId.current,
			});
			await refresh();
			toast(`Snapshot ${name.trim()} taken`, { kind: "success" });
			onClose();
		} catch (failure) {
			setError(messageOf(failure));
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Take snapshot"
			subtitle={machine.name}
			icon="camera"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					{allowance.allowed ? (
						<Button
							variant="primary"
							loading={busy}
							onClick={() => void take()}
						>
							Take snapshot
						</Button>
					) : running ? (
						<Button
							variant="primary"
							icon="power"
							onClick={() => {
								void power(machine.name, "shutdown");
								onClose();
							}}
						>
							Shut down
						</Button>
					) : null}
				</>
			}
		>
			{!allowance.allowed ? (
				<Banner
					kind="warn"
					title={
						running
							? "A running machine cannot be snapshotted here"
							: "Snapshots are not possible here"
					}
				>
					{allowance.reason ?? "The host does not support it."}
					{running ? " Shut the machine down, then take the snapshot." : ""}
				</Banner>
			) : null}
			{warnings.map((warning) => (
				<Banner key={warning} kind="warn">
					{warning}
				</Banner>
			))}
			{error ? <Banner kind="error">{error}</Banner> : null}
			{allowance.allowed ? (
				<>
					<Field
						label="Name"
						htmlFor="snap-name"
						error={touched && problem ? problem : undefined}
					>
						<Input
							id="snap-name"
							mono
							value={name}
							invalid={touched && problem !== null}
							onChange={(event) => setTyped(event.target.value)}
							onBlur={() => setTouched(true)}
						/>
					</Field>
					<Field label="Description" htmlFor="snap-desc" optional>
						<Textarea
							id="snap-desc"
							rows={2}
							maxLength={500}
							value={description}
							placeholder="What state is this? (e.g. before upgrading to 13.2)"
							onChange={(event) => setDescription(event.target.value)}
						/>
					</Field>
					{memoryChoice ? (
						<Checkbox
							name="memory"
							label="Include the memory"
							desc="Rolling back resumes exactly where the machine is now. Without it, a roll back restarts the machine from the saved disk. The memory file is as large as the machine's RAM."
							checked={withMemory}
							onChange={(event) => setWithMemory(event.target.checked)}
						/>
					) : null}
					<p className="help">
						{running
							? memory
								? "The machine keeps running. Its memory is included, so a roll back resumes exactly where it is now."
								: "The machine keeps running. Only the disk is saved, so a roll back restarts it from that disk."
							: `${machine.name} is stopped, so the snapshot captures the disk only. That is perfectly consistent.`}
					</p>
				</>
			) : null}
		</Dialog>
	);
}

/** Roll back to a snapshot, with a safety snapshot of the current state first (on by default). */
export function RollbackDialog({
	machine,
	snapshot,
	onClose,
}: {
	machine: MachineDetail;
	snapshot: Snapshot;
	onClose: () => void;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const refresh = useRefresh(machine.name);
	const toast = useToast();
	const opId = useRef(crypto.randomUUID());
	const [safety, setSafety] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [safetyName] = useState(
		() => `before-rollback-${snapshotStamp(Date.now(), timeZone).slice(-4)}`,
	);

	async function rollBack() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.snapshots.revert.mutate({
				name: machine.name,
				snapshot: snapshot.name,
				...(safety ? { safetySnapshot: safetyName } : {}),
				opId: opId.current,
			});
			await refresh();
			toast(`${machine.name} rolled back to ${snapshot.name}`, {
				kind: "success",
			});
			onClose();
		} catch (failure) {
			setError(messageOf(failure));
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Roll back to “${snapshot.name}”?`}
			subtitle={machine.name}
			icon="undo"
			tone="bad"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="danger"
						loading={busy}
						onClick={() => void rollBack()}
					>
						Roll back
					</Button>
				</>
			}
		>
			<Banner kind="error" title="Everything since this snapshot is lost">
				Files, installed programs and settings changed in {machine.name} since
				then are discarded and cannot be recovered. Snapshots newer than this
				one are kept.
			</Banner>
			{error ? <Banner kind="error">{error}</Banner> : null}
			<ul className="mch-bullets">
				<li>
					{snapshot.includesMemory
						? "The machine resumes with the memory it had at that moment."
						: `The snapshot has no memory state, so ${machine.name} ${machine.state === "running" ? "is restarted from the saved disk" : "boots from the saved disk next time"}.`}
				</li>
				<li>Backups elsewhere are not affected.</li>
			</ul>
			<Checkbox
				label="Take a safety snapshot of the current state first"
				desc={`Named ${safetyName}. You can return to it if this was a mistake.`}
				checked={safety}
				onChange={(event) => setSafety(event.target.checked)}
			/>
		</Dialog>
	);
}

/** Delete confirmation. */
export function DeleteSnapshotDialog({
	machine,
	snapshot,
	onClose,
}: {
	machine: MachineDetail;
	snapshot: Snapshot;
	onClose: () => void;
}) {
	const refresh = useRefresh(machine.name);
	const toast = useToast();
	const opId = useRef(crypto.randomUUID());
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Delete snapshot “${snapshot.name}”?`}
			message="You can no longer roll back to this point. Other snapshots keep working."
			confirmLabel="Delete snapshot"
			danger
			// the dialog waits for the delete and shows a failure in itself
			onConfirm={async () => {
				await trpcClient.machines.snapshots.delete.mutate({
					name: machine.name,
					snapshot: snapshot.name,
					opId: opId.current,
				});
				await refresh();
				toast(`Snapshot ${snapshot.name} deleted`, { kind: "success" });
			}}
		/>
	);
}

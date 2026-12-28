import type { MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import {
	OnlyCopyNotice,
	STILL_LOOKING,
	useOnlyCopy,
} from "@/features/machines/move/OnlyCopyNotice";
import { placeOfDisk, placeText, usePlaces } from "@/features/machines/places";
import { refreshCapacity } from "@/features/machines/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** How long "Shut down and delete" waits for the machine to stop before it gives up and says so. */
export const SHUTDOWN_WAIT_MS = 90_000;

/** States in which the guest cannot answer an ACPI shutdown request, so the machine is forced off. */
const CANNOT_SHUT_DOWN = new Set(["paused", "crashed", "suspended"]);

type Phase = "idle" | "shutting-down" | "deleting";

/**
 * Deletes the machine (design rule 2). The disks are kept unless "Also delete its disks" is ticked, and the name must be
 * typed to confirm. A machine that runs cannot be deleted: "Delete machine" is disabled and says why, and "Shut down and
 * delete" does what the owner would do by hand (asks the machine to shut down, waits until it has stopped, deletes it).
 * The dialog stays open while that runs and shows a failure inline.
 */
export function DeleteDialog({
	machine,
	originalOn,
	onClose,
	onDeleted,
}: {
	machine: MachineDetail;
	/** The box that keeps the original of a machine that was moved, by its name. */
	originalOn?: string;
	onClose: () => void;
	onDeleted: () => void;
}) {
	const queryClient = useQueryClient();
	const [deleteDisks, setDeleteDisks] = useState(false);
	// the files on a data disk: when they are kept, nothing in the panel shows them any more
	const onData = machine.disks.filter((d) => {
		const place = placeOfDisk(d);
		return machine.box === "local" && place !== null && place !== "system";
	});
	const places = usePlaces(onData.length > 0).data;
	const [typed, setTyped] = useState("");
	const [phase, setPhase] = useState<Phase>("idle");
	const [error, setError] = useState<string>();
	const stopped = machine.state === "stopped";
	const busy = phase !== "idle";
	const matches = typed.trim() === machine.name;
	const onlyCopy = useOnlyCopy(machine);
	// the delete waits for the answer: it must not come after the deletion
	const looking = onlyCopy.waiting ? STILL_LOOKING : undefined;
	// the page may not know the boxes (a network where Settings is hidden): the original is told all the same
	const keptOn = originalOn ?? (onlyCopy.kept ? onlyCopy.fromName : undefined);

	const remove = async () => {
		await trpcClient.machines.delete.mutate({
			name: machine.name,
			deleteDisks,
			opId: crypto.randomUUID(),
		});
		void refreshCapacity(queryClient);
		onDeleted();
	};

	const deleteNow = async () => {
		setError(undefined);
		setPhase("deleting");
		try {
			await remove();
		} catch (cause) {
			setError(errorText(cause, "The machine could not be deleted."));
			setPhase("idle");
		}
	};

	// "Shut down and delete": the machine is asked to shut down, and the delete follows when the live state says "stopped".
	const shutDownAndDelete = async () => {
		setError(undefined);
		setPhase("shutting-down");
		try {
			await trpcClient.machines.power.mutate({
				name: machine.name,
				// A paused, crashed or suspended machine cannot answer an ACPI request.
				action: CANNOT_SHUT_DOWN.has(machine.state) ? "forceOff" : "shutdown",
				opId: crypto.randomUUID(),
			});
		} catch (cause) {
			setError(errorText(cause, "The machine could not be shut down."));
			setPhase("idle");
		}
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when the live state changes while a shutdown is awaited
	useEffect(() => {
		if (phase === "shutting-down" && machine.state === "stopped")
			void deleteNow();
	}, [machine.state, phase]);
	useEffect(() => {
		if (phase !== "shutting-down") return;
		const timer = setTimeout(() => {
			setPhase("idle");
			setError(
				"The machine did not shut down. Use Force off in its menu, then delete it.",
			);
		}, SHUTDOWN_WAIT_MS);
		return () => clearTimeout(timer);
	}, [phase]);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={`Delete ${machine.name}?`}
			icon="alert-triangle"
			tone="bad"
			size="sm"
			closeDisabled={busy}
			footer={
				<>
					<Button disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					{stopped ? null : (
						<Button
							variant="danger"
							loading={phase === "shutting-down"}
							disabled={busy || !matches}
							disabledReason={looking}
							onClick={() => void shutDownAndDelete()}
						>
							Shut down and delete
						</Button>
					)}
					<Button
						variant="danger"
						solid
						loading={phase === "deleting"}
						disabled={stopped ? busy || !matches : undefined}
						disabledReason={
							stopped
								? looking
								: "The machine is running. Shut it down first, or use Shut down and delete."
						}
						onClick={() => void deleteNow()}
					>
						Delete machine
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					This will remove the machine, its settings, its firmware variables,
					its TPM state and its snapshot records.
					{stopped
						? ""
						: " The machine is running: it has to be shut down before it can be deleted."}
				</p>
				{keptOn ? (
					<Banner kind="warn">
						The original of this machine is kept on {keptOn}, and deleting the
						machine does not delete it. Without this machine it is the only
						copy.
					</Banner>
				) : null}
				<OnlyCopyNotice machine={machine} what="delete" />
				<Checkbox
					name="deleteDisks"
					label="Also delete its disks"
					desc="The disk files are removed for good. Keep them unless you want the data gone."
					checked={deleteDisks}
					disabled={busy}
					onChange={(event) => setDeleteDisks(event.target.checked)}
				/>
				{deleteDisks
					? null
					: onData.map((d) => (
							<p key={d.target} className="help">
								<span className="mono">{d.volume}</span> stays on{" "}
								{placeText(placeOfDisk(d) ?? "system", places)} and takes space
								there.
							</p>
						))}
				<div className="field">
					<label className="label" htmlFor="confirm-input">
						Type <code className="m">{machine.name}</code> to confirm
					</label>
					<input
						id="confirm-input"
						className="control mono"
						autoComplete="off"
						spellCheck={false}
						placeholder={machine.name}
						value={typed}
						disabled={busy}
						data-autofocus
						onChange={(event) => setTyped(event.target.value)}
					/>
				</div>
				{phase === "shutting-down" ? (
					<p className="muted" role="status">
						Shutting down {machine.name}… it is deleted as soon as it has
						stopped.
					</p>
				) : null}
				{error ? (
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

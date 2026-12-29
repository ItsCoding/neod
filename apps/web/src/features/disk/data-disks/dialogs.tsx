import {
	type DataDiskUser,
	type DataDiskView,
	type Drive,
	driveLayoutDigest,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { UserRows } from "./Users";

export function RenameDialog({
	disk,
	onClose,
	onDone,
}: {
	disk: DataDiskView;
	onClose: () => void;
	onDone: () => Promise<unknown>;
}) {
	const [name, setName] = useState(disk.name);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const wanted = name.trim();
	const save = async () => {
		if (busy || wanted === "") return;
		setBusy(true);
		setError(undefined);
		try {
			if (wanted !== disk.name)
				await trpcClient.disk.data.rename.mutate({
					slot: disk.slot,
					name: wanted,
				});
			await onDone();
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open
			size="sm"
			onOpenChange={(open) => !open && !busy && onClose()}
			title="Rename the disk"
			icon="edit"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={wanted === ""}
						onClick={() => void save()}
					>
						Save
					</Button>
				</>
			}
		>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<Field
					label="Name"
					htmlFor="data-disk-name"
					error={error}
					help="Only the name in neod changes. The files and what uses them stay as they are."
				>
					<Input
						id="data-disk-name"
						value={name}
						maxLength={32}
						autoComplete="off"
						invalid={error !== undefined}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
			</form>
		</Dialog>
	);
}

const TAKE_DOWN = (
	<>
		Shut down a machine on its page, and press <b>Take down</b> on the Settings
		tab of an app, also of one that only waits for the disk.
	</>
);

/** Taking a disk out of use, or ejecting a removable one. While something uses it, the dialog names that instead. */
export function StopDialog({
	disk,
	users,
	eject,
	onClose,
	onDone,
}: {
	disk: DataDiskView;
	users: readonly DataDiskUser[];
	/** The drive to eject; left out: only stop. */
	eject?: Drive;
	onClose: () => void;
	onDone: () => Promise<unknown>;
}) {
	const toast = useToast();
	const now = users.filter((u) => u.now);
	const later = users.filter((u) => !u.now);
	const uses = (kind: DataDiskUser["kind"]) => now.some((u) => u.kind === kind);
	if (now.length > 0)
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title={`${disk.name} is still in use`}
				icon="alert-triangle"
				footer={<Button onClick={onClose}>Close</Button>}
			>
				<div className="stack-16">
					<UserRows users={now} onLeave={onClose} />
					{disk.state === "errors" ? (
						<p>
							Restart the server instead: that connects the disk anew, and
							nothing of this has to be stopped for it.
						</p>
					) : null}
					{disk.state === "failed" ? (
						<>
							<p>All of these have to let go of it first.</p>
							{uses("machine") || uses("app") ? (
								<p>
									{TAKE_DOWN} Start it yourself once the disk is in use again.
								</p>
							) : null}
							{uses("docker") ? (
								<p>
									Docker's images: press <b>Use the system disk again</b> on
									this page.
								</p>
							) : null}
							{uses("drop") ? (
								<p>
									Drop: while it has items on the disk, the disk cannot be put
									aside. Connect it again, or take it off the list with the
									command on its card; Drop then needs another place. Without
									items, choose another place in Drop's settings.
								</p>
							) : null}
						</>
					) : disk.state === "errors" ? (
						uses("docker") || uses("drop") ? null : (
							<p>
								Without a restart, all of these have to let go of it first.{" "}
								{TAKE_DOWN} Start it yourself afterwards.
							</p>
						)
					) : (
						<p>
							Stop these, or move them to another disk. Then you can{" "}
							{eject ? "eject" : "stop using"} this one. Your own files do not
							block it.
						</p>
					)}
				</div>
			</Dialog>
		);
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={eject ? `Eject ${disk.name}?` : `Stop using ${disk.name}?`}
			confirmLabel={eject ? "Eject" : "Stop using it"}
			message={
				<div className="stack-16">
					<p>
						{eject
							? "neod writes out what is left and switches the drive off. Then you can unplug it. neod connects it again when you plug it in."
							: disk.state === "failed"
								? "neod does not try to connect the disk any more, until you press Use again."
								: "neod disconnects the disk and does not connect it again by itself."}{" "}
						{disk.state === "errors" ? (
							"Press Use again afterwards to connect it anew."
						) : disk.state === "failed" ? (
							"Nothing on it is changed."
						) : (
							<b>Every file stays on the disk.</b>
						)}
					</p>
					{later.length > 0 ? (
						<div>
							<p>These do not start until the disk is in use again:</p>
							<UserRows users={later} onLeave={onClose} />
						</div>
					) : null}
				</div>
			}
			onConfirm={async () => {
				if (eject) {
					await trpcClient.disk.data.eject.mutate({
						slot: disk.slot,
						driveId: eject.id,
						expect: driveLayoutDigest(eject),
					});
					toast(`${disk.name} is ejected. You can unplug it now.`, {
						kind: "success",
					});
				} else {
					await trpcClient.disk.data.stop.mutate({ slot: disk.slot });
					toast(`${disk.name} is not in use any more`, { kind: "success" });
				}
				await onDone();
			}}
		/>
	);
}

/** Taking a place off the list whose set up was cut off, or that neod has no record of. Nothing on the disk changes. */
export function TakeOffDialog({
	slot,
	name,
	onClose,
	onDone,
}: {
	slot: DataDiskView["slot"];
	name: string;
	onClose: () => void;
	onDone: () => Promise<unknown>;
}) {
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Take ${name} off the list?`}
			confirmLabel="Take it off"
			message="neod forgets this place. Nothing on the disk is changed or erased, and you can set the disk up again."
			onConfirm={async () => {
				await trpcClient.disk.data.clear.mutate({ slot });
				await onDone();
			}}
		/>
	);
}

/** What went wrong with an action of a card. */
export const ActionFailed = ({ text }: { text: string }) => (
	<Banner kind="error" title="That did not work">
		{text}
	</Banner>
);

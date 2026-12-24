import { driveLayoutDigest, type FilePlace } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useDriveBlocked } from "@/features/disk/drives/actions";
import { isConfirmCancelled, neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/**
 * The refusals of a busy share (the helper's words), where forcing helps. What neod itself refuses ("Cannot unmount …")
 * stays refused with force.
 */
const BUSY = /^The share (is busy|could not be unmounted)/;

const FORCE_HELP =
	"Programs still in the share keep the old view until they leave it.";

/**
 * Connect and Disconnect of a NAS share and Eject of a drive, from the places: the NAS page's mount and unmount and the
 * Disk app's eject. A share is first disconnected the ordinary way; only when it is busy the server names who holds it and
 * "Unmount anyway" is offered. `dialog` is that question, to be drawn by whoever uses this.
 */
export function useShareActions({
	onGone,
}: {
	/** A drive was ejected: nothing below this path is there any more. */
	onGone?: (path: string) => void;
} = {}) {
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const toast = useToast();
	const [busy, setBusy] = useState<string>();
	// the same Settings row as the Disk app's buttons: the server refuses where it is view only
	const refused = useDriveBlocked();
	const [held, setHeld] = useState<{ place: FilePlace; message: string }>();

	// this server's places and folders only: asking a saved server again is a sign-in
	const refresh = () =>
		Promise.all(
			[
				["files", "home"],
				["files", "list"],
				["storage", "mounts"],
			].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
		);

	const run = async (
		place: FilePlace,
		failed: string,
		work: () => Promise<string>,
		/** A busy share is asked about (a disconnect only). */
		asks = false,
	) => {
		setBusy(place.path);
		try {
			toast(await work(), { kind: "success" });
			setHeld(undefined);
		} catch (error) {
			const message = (error as Error).message;
			if (asks && neoCode(error) === "CONFLICT" && BUSY.test(message))
				setHeld({ place, message });
			else if (!isConfirmCancelled(error)) {
				setHeld(undefined);
				toast.error(failed, error);
			}
		} finally {
			await refresh();
			setBusy(undefined);
		}
	};
	const name = (place: FilePlace) => place.detach?.name as string;

	const connect = (place: FilePlace) =>
		run(place, `Could not connect ${place.label}`, async () => {
			await retry(() =>
				trpcClient.storage.mounts.mount.mutate({ name: name(place) }),
			);
			return `${place.label} is connected.`;
		});
	const disconnect = (place: FilePlace, force = false) =>
		run(
			place,
			`Could not disconnect ${place.label}`,
			async () => {
				await retry(() =>
					trpcClient.storage.mounts.unmount.mutate(
						force ? { name: name(place), force: true } : { name: name(place) },
					),
				);
				return `${place.label} is disconnected.`;
			},
			true,
		);
	const eject = (place: FilePlace) =>
		run(place, `Could not eject ${place.label}`, async () => {
			const list = await trpcClient.disk.drives.query();
			const drive = list.drives.find((d) =>
				d.partitions.some((p) => p.mountpoints.includes(place.path)),
			);
			if (!drive) throw new Error("That drive is not there any more.");
			await retry(() =>
				trpcClient.disk.drive.eject.mutate({
					driveId: drive.id,
					expect: driveLayoutDigest(drive),
				}),
			);
			onGone?.(place.path);
			await queryClient.invalidateQueries({ queryKey: ["disk", "drives"] });
			return `${place.label} can be unplugged.`;
		});

	/** Asks the shares for their state of now (the places keep the one of the last health check), then reads them again. */
	const recheck = async (path: string) => {
		setBusy(path);
		try {
			await trpcClient.storage.mounts.list.query();
		} catch {
			// the places are read again all the same, and say what neod knows
		} finally {
			await refresh();
			setBusy(undefined);
		}
	};

	const dialog = held ? (
		<Dialog
			open
			onOpenChange={(open) => !open && setHeld(undefined)}
			title={`Disconnect ${held.place.label}?`}
			subtitle={held.place.path}
			size="sm"
			footer={
				<>
					<Button onClick={() => setHeld(undefined)}>Cancel</Button>
					<Button
						variant="danger"
						loading={busy !== undefined}
						onClick={() => void disconnect(held.place, true)}
					>
						Unmount anyway
					</Button>
				</>
			}
		>
			<div className="stack-8">
				<Banner kind="warn">{held.message}</Banner>
				<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
					{FORCE_HELP} Nothing is deleted.
				</p>
			</div>
		</Dialog>
	) : null;

	return { busy, refused, connect, disconnect, eject, recheck, dialog };
}

export type ShareActions = ReturnType<typeof useShareActions>;

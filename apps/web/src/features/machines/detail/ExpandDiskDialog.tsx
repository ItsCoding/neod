import type { Disk, MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { CodeBlock } from "@/components/ui/code-block";
import { Dialog } from "@/components/ui/dialog";
import { Field, Slider } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { formatBytes, formatGiB } from "@/features/machines/format";
import { capacityOn, placeOfDisk, usePlaces } from "@/features/machines/places";
import { refreshCapacity, useCapacity } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

const GIB = 1024 ** 3;
const MAX_GIB = 65536;

const LINUX_STEPS = `# 1. Grow the partition (root is partition 2 on /dev/vda)
sudo growpart /dev/vda 2
# 2. Grow the ext4 filesystem to fill it
sudo resize2fs /dev/vda2
# 3. Check the result
df -h /`;

const WINDOWS_STEPS = `# Run in an elevated PowerShell
Resize-Partition -DriveLetter C -Size (Get-PartitionSupportedSize -DriveLetter C).SizeMax`;

/** Only larger sizes: the slider starts one GiB above the current size. */
export function expandRange(disk: Disk, freeBytes: number) {
	const currentGiB = Math.floor(disk.capacityBytes / GIB);
	const max = Math.min(MAX_GIB, currentGiB + Math.floor(freeBytes / GIB));
	const start = Math.min(
		max,
		Math.max(currentGiB + 1, Math.round((currentGiB * 1.5) / 10) * 10),
	);
	return { currentGiB, min: currentGiB + 1, max, start };
}

/**
 * Grows a disk (`machines.disks.expand`). Disks only grow: the slider starts above the current size and the server
 * refuses anything smaller. After success the guest steps say how to use the new space.
 */
export function ExpandDiskDialog({
	machine,
	disk,
	onClose,
}: {
	machine: MachineDetail;
	disk: Disk;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const capacity = useCapacity();
	// a disk on a data disk grows into the room of that disk
	const place = placeOfDisk(disk) ?? "system";
	const places = usePlaces(place !== "system").data;
	const free = capacity.data
		? capacityOn(capacity.data, places, place).pool.availableBytes
		: 0;
	const range = expandRange(disk, free);
	// The pool size arrives after the dialog opens, so the slider follows `range.start` until the owner moves it.
	const [picked, setPicked] = useState<number | null>(null);
	const size = Math.min(
		Math.max(picked ?? range.start, range.min),
		Math.max(range.min, range.max),
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<number | null>(null);
	const [guest, setGuest] = useState<"linux" | "windows">("linux");
	// Grown by (bytes): the disk need not be a whole number of GiB, so this is not `size - currentGiB`.
	const deltaBytes = size * GIB - disk.capacityBytes;
	const overFree = deltaBytes > free;

	async function expand() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.disks.expand.mutate({
				name: machine.name,
				target: disk.target,
				newSizeGiB: size,
				opId: crypto.randomUUID(),
			});
			void refreshCapacity(queryClient);
			await queryClient.invalidateQueries({
				queryKey: detailKey(machine.name),
			});
			setDone(size);
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	const title = "Expand disk";
	const subtitle = `${machine.name} · ${disk.target} · ${formatBytes(disk.capacityBytes)} now`;

	if (done !== null) {
		return (
			<Dialog
				open
				onOpenChange={(open) => {
					if (!open) onClose();
				}}
				title={title}
				subtitle={subtitle}
				icon="hard-drive"
				footer={
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				}
			>
				<Banner kind="success" title={`Disk is now ${formatGiB(done)}`}>
					The virtual disk grew, but the partition and filesystem inside{" "}
					{machine.name} still have their old size. One more step in the guest:
				</Banner>
				<div className="mt16">
					<Segmented
						label="Guest OS"
						value={guest}
						onValueChange={(value) => setGuest(value as "linux" | "windows")}
						options={[
							{ value: "linux", label: "Linux" },
							{ value: "windows", label: "Windows" },
						]}
					/>
				</div>
				<div className="mt12">
					{guest === "linux" ? (
						<CodeBlock
							code={LINUX_STEPS}
							lang="sh"
							title="Linux guest · ext4"
						/>
					) : (
						<>
							<CodeBlock
								code={WINDOWS_STEPS}
								lang="sh"
								title="Windows guest · PowerShell"
							/>
							<p className="help mt8">
								Or open Disk Management, right-click the C: volume and choose{" "}
								<b>Extend Volume</b>.
							</p>
						</>
					)}
				</div>
			</Dialog>
		);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={title}
			subtitle={subtitle}
			icon="hard-drive"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={overFree || range.max <= range.currentGiB}
						onClick={() => void expand()}
					>
						Expand disk
					</Button>
				</>
			}
		>
			{error ? <Banner kind="error">{error}</Banner> : null}
			<div className="mch-sizes">
				<div>
					<small>Current size</small>
					<b>{formatBytes(disk.capacityBytes)}</b>
				</div>
				<div>
					<small>New size</small>
					<b>{formatGiB(size)}</b>
				</div>
				<div className="mch-delta">+{formatBytes(deltaBytes)}</div>
			</div>
			<Field label="New size">
				<Slider
					label="New disk size"
					min={range.min}
					max={Math.max(range.min, range.max)}
					step={1}
					value={size}
					format={formatGiB}
					onValueChange={setPicked}
				/>
			</Field>
			<p className={overFree ? "err mt8" : "help mt8"}>
				{overFree
					? `Not enough space: ${formatBytes(deltaBytes)} more than the pool has free (${formatBytes(free)}).`
					: `Disks can only grow, never shrink. Growing is ${disk.bus === "virtio" && machine.state === "running" ? "live, no restart needed" : "applied immediately"}. Next you will see how to use the new space inside the guest.`}
			</p>
		</Dialog>
	);
}

import {
	type Drive,
	type DriveBus,
	type DrivePartition,
	erasePhrase,
} from "@neo/shared";
import { formatSize } from "../format";

const BUS: Record<DriveBus, string> = {
	sata: "SATA",
	nvme: "NVMe",
	usb: "USB",
	mmc: "SD card",
	virtio: "Virtual",
	other: "Disk",
};

export const busLabel = (bus: DriveBus): string => BUS[bus];

/** `/dev/sda1` as `sda1`: the table says the device without the folder. */
export const deviceName = (path: string): string =>
	path.replace(/^\/dev\//, "");

/** What the owner types before a drive is changed for good, and what the field says about it (`erasePhrase`). */
export function confirmPhrase(drive: {
	path: string;
	partitions: readonly { fsType: string | null }[];
}): { phrase: string; help: string } {
	const holdsFiles = drive.partitions.some((p) => p.fsType !== null);
	return {
		phrase: erasePhrase(drive.path, holdsFiles),
		help: holdsFiles
			? "This drive holds files, so write erase before its name."
			: "The name of the drive, as it is listed on the card.",
	};
}

/** What the card calls a drive: vendor and model when it tells them, else its device. */
export function driveTitle(drive: Drive): string {
	const model = drive.model ?? "";
	const vendor = drive.vendor ?? "";
	const full =
		vendor !== "" && !model.toLowerCase().startsWith(vendor.toLowerCase())
			? `${vendor} ${model}`.trim()
			: model;
	return full !== "" ? full : `Drive ${deviceName(drive.path)}`;
}

/** A partition as the table names it: its device, and the label when it has one. */
export function partitionName(p: DrivePartition): string {
	return deviceName(p.path);
}

/** "118 GB (26 %)" for a mounted file system; null when nothing is known. */
export function usedText(p: DrivePartition): string | null {
	if (p.usedBytes === null) return null;
	const share =
		p.sizeBytes > 0
			? ` (${Math.round((p.usedBytes / p.sizeBytes) * 100)} %)`
			: "";
	return `${formatSize(p.usedBytes)}${share}`;
}

/** One line for the bar: what a screen reader hears. */
export function barSummary(drive: Drive): string {
	if (drive.partitions.length === 0)
		return `${driveTitle(drive)} has no partition`;
	return `${driveTitle(drive)}: ${drive.partitions
		.map((p) => `${partitionName(p)} ${formatSize(p.sizeBytes)}`)
		.join(", ")}`;
}

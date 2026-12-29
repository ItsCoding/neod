import type { ImageFormat, IsoImage } from "@neo/shared";
import { makerDay, systemOf } from "@/features/machines/library/ready";

// What the library says about a disk image: what neod found when it checked the file, and where the file is from.

const FORMAT_NAME: Record<ImageFormat, string> = {
	qcow2: "QCOW2",
	raw: "RAW",
	vmdk: "VMDK",
	vhdx: "VHDX",
	vhd: "VHD",
};

/** The format, or what is to be said while it is not known. */
export function formatText(image: IsoImage): string {
	if (image.format)
		return `${FORMAT_NAME[image.format]}${image.compressed ? ", compressed" : ""}`;
	if (image.compressed) return "Compressed, checked when used";
	return "Not checked yet";
}

/** What the file takes; libvirt's figure for one neod has not checked. */
export const fileBytesOf = (image: IsoImage): number =>
	image.fileBytes ?? image.sizeBytes;

export function originText(image: IsoImage): string | null {
	const { origin } = image;
	if (!origin) return null;
	switch (origin.kind) {
		case "upload":
			return "Uploaded";
		case "address":
			return "From a web address";
		case "machine":
			return origin.ref ? `Made from ${origin.ref}` : "Made from a machine";
		case "ready": {
			const label = systemOf(origin.ref ?? "")?.label ?? "Ready system";
			return origin.makerDate
				? `${label}, made on ${makerDay(origin.makerDate)}`
				: label;
		}
	}
}

/** Whether a file of this name goes to the disk images (the server decides by the name too: `guessKind`). */
export const isDiskImageName = (name: string): boolean =>
	!/^virtio-win/i.test(name) && /\.(qcow2|vmdk|vhdx|img|raw|xz)$/i.test(name);

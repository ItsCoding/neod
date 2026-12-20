import type { ICloudDisk } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { formatBytes } from "../shell/format";

/** What an archive on this host's disk may use, and why a NAS share is better for a large library. */
export function DiskNote({
	disk,
	title = "The archive is on this host's disk",
}: {
	disk: ICloudDisk;
	title?: string;
}) {
	return (
		<Banner
			kind={disk.freeBytes < disk.reserveBytes ? "warn" : "info"}
			title={title}
		>
			<span>
				This host's disk has {formatBytes(disk.freeBytes)} free of{" "}
				{formatBytes(disk.totalBytes)}.{" "}
				{disk.withNeo
					? `It also holds neod, Docker and the machines, so neod keeps ${formatBytes(disk.reserveBytes)} free and stops the copy there. `
					: ""}
				A photo library is often hundreds of gigabytes: a NAS share is better
				for a large one.
			</span>
		</Banner>
	);
}

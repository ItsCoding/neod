import { describe, expect, it } from "vitest";
import { shareGroups } from "./share-groups.js";

const line = (
	id: number,
	dev: string,
	point: string,
	fstype: string,
	source: string,
) => `${id} 25 ${dev} / ${point} rw,relatime - ${fstype} ${source} rw`;

describe("shareGroups", () => {
	it("puts two shares with one device into one group, named in alphabetical order", () => {
		const text = [
			line(40, "0:41", "/mnt/neo/photos", "nfs4", "192.168.1.5:/export/photos"),
			line(41, "0:41", "/mnt/neo/media", "nfs4", "192.168.1.5:/export/media"),
			line(42, "0:42", "/mnt/neo/backups", "nfs", "192.168.1.5:/export/bk"),
		].join("\n");
		expect(shareGroups(text, ["photos", "media", "backups"])).toEqual([
			{ label: "backups", members: ["backups"], device: "0:42" },
			{ label: "media, photos", members: ["media", "photos"], device: "0:41" },
		]);
	});

	it("gives a share without an NFS mount its own group with no device", () => {
		const text = [
			line(40, "0:41", "/mnt/neo/photos", "nfs4", "192.168.1.5:/export/photos"),
			// only the automount that waits for a first use
			line(43, "0:50", "/mnt/neo/media", "autofs", "systemd-1"),
		].join("\n");
		expect(shareGroups(text, ["photos", "media", "backups"])).toEqual([
			{ label: "backups", members: ["backups"], device: null },
			{ label: "media", members: ["media"], device: null },
			{ label: "photos", members: ["photos"], device: "0:41" },
		]);
	});
});

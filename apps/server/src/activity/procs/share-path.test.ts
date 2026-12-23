import type { HeldFile } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { sharePathOf } from "./share-path.js";

const NAS = "192.168.1.5:/export";
const SHARES = [
	{ name: "photos", source: `${NAS}/photos`, device: "0:41" },
	{ name: "media", source: "192.168.1.5:/srv/media", device: "0:42" },
	// one export inside the other, one file system
	{ name: "all", source: `${NAS}/all`, device: "0:43" },
	{ name: "inner", source: `${NAS}/all/inner`, device: "0:43" },
];

const held = (
	mountPoint: string,
	below: string,
	source: string | null,
	device = "0:41",
): HeldFile & { device: string } => ({
	fd: 3,
	mountPoint,
	below,
	kind: "file",
	access: "read",
	append: false,
	pos: 0,
	deleted: below === "",
	source,
	device,
});

const share = (name: string, path: string, inside: string | null = null) => ({
	share: name,
	path,
	place: "share",
	inside,
});
const app = (name: string, path: string) => ({
	share: name,
	path,
	place: "app",
	inside: null,
});

describe("sharePathOf", () => {
	it.each([
		{
			name: "a program of the host on the share itself",
			file: held("/mnt/neo/photos", "/2024/IMG_0412.HEIC", `${NAS}/photos`),
			want: share("photos", "/2024/IMG_0412.HEIC"),
		},
		{
			name: "the share's own folder",
			file: held("/mnt/neo/photos", "/", `${NAS}/photos`),
			want: share("photos", "/"),
		},
		{
			name: "a container's bind of the whole share",
			file: held("/photos", "/a.jpg", `${NAS}/photos`),
			want: share("photos", "/a.jpg", "/photos/a.jpg"),
		},
		{
			name: "a sub folder bind",
			file: held("/usr/src/app/upload", "/f", `${NAS}/photos/upload`),
			want: share("photos", "/upload/f", "/usr/src/app/upload/f"),
		},
		{
			name: "the sub folder itself",
			file: held("/data", "/", `${NAS}/photos/upload`),
			want: share("photos", "/upload", "/data"),
		},
		{
			name: "the Notes bind",
			file: held("/var/lib/neonotesnas", "/a.md", `${NAS}/photos/neo-notes`),
			want: share("photos", "/neo-notes/a.md"),
		},
		{
			name: "one export inside the other: the longest source wins",
			file: held("/in", "/f", `${NAS}/all/inner/x`, "0:43"),
			want: share("inner", "/x/f", "/in/f"),
		},
		{
			name: "one export inside the other: beside the inner one",
			file: held("/out", "/f", `${NAS}/all/other`, "0:43"),
			want: share("all", "/other/f", "/out/f"),
		},
		{
			name: "/srv/media2 is not inside /srv/media",
			file: held("/m", "/f", "192.168.1.5:/srv/media2", "0:42"),
			want: app("media", "/m/f"),
		},
		{
			name: "a source that is the parent of the shares",
			file: held("/all", "/photos/a.jpg", NAS),
			want: app("photos", "/all/photos/a.jpg"),
		},
		{
			name: "another export of the same server",
			file: held("/x", "/f", "192.168.1.5:/other/photos"),
			want: app("photos", "/x/f"),
		},
		{
			name: "a source that was too long to be given",
			file: held("/x", "/f", null),
			want: app("photos", "/x/f"),
		},
		{
			name: "a fitting source on another device does not count",
			file: held("/x", "/f", `${NAS}/photos`, "0:42"),
			want: app("media", "/x/f"),
		},
		{
			name: "a group of two shares, not mapped: the group's label",
			file: held("/x", "/f", null, "0:43"),
			want: app("all, inner", "/x/f"),
		},
		{
			name: "the end of a long path, cut by the helper",
			file: held("/mnt/neo/photos", "/…/b.jpg", `${NAS}/photos`),
			want: share("photos", "/…/b.jpg"),
		},
		{
			name: "a deleted file has no path",
			file: held("/photos", "", `${NAS}/photos/upload`),
			want: share("photos", ""),
		},
	])("$name", ({ file, want }) => {
		expect(sharePathOf(file, SHARES)).toEqual(want);
	});

	it("maps below an export of the server's root", () => {
		const shares = [{ name: "nas", source: "192.168.1.5:/", device: "0:41" }];
		expect(sharePathOf(held("/x", "/f", "192.168.1.5:/sub"), shares)).toEqual(
			share("nas", "/sub/f", "/x/f"),
		);
	});

	it("a share that is not mounted takes no file", () => {
		const shares = [{ name: "photos", source: null, device: "0:41" }];
		expect(sharePathOf(held("/x", "/f", `${NAS}/photos`), shares)).toEqual(
			app("photos", "/x/f"),
		);
	});
});

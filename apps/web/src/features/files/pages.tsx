import {
	DomainName,
	DriveTarget,
	SessionId,
	SshServerId,
	VolumeGroupId,
	VolumePath,
	VolumeRef,
} from "@neo/shared";
import { lazyRouteComponent } from "@tanstack/react-router";
import { Suspense } from "react";
import { Skeleton } from "@/components/ui/empty";
import { type AnyPageDef, definePage } from "@/page-def";
import { filesAddress, filesTitle } from "./href";
import { hasControlChars, parentOf } from "./paths";

/** The file browser loads only when a Files window opens. */
const FilesPage = lazyRouteComponent(() => import("./FilesPage"), "FilesPage");

/** An absolute path, without control characters: the folder may be typed into a terminal (the "Open in terminal" cd). */
const absolute = (value: unknown) =>
	typeof value === "string" && value.startsWith("/") && !hasControlChars(value)
		? value
		: undefined;
/** The token that tells Files windows apart (what the desktop's `newInstance` makes). */
const token = (value: unknown) =>
	typeof value === "string" && /^[a-z0-9]{1,16}$/.test(value)
		? value
		: undefined;
// A name typed into an address unmarked (`?target=2026`) arrives as a number: it is still a name. Dropped, the window
// would show this server's files.
const machineName = (value: unknown) => {
	const parsed = DomainName.safeParse(
		typeof value === "number" || typeof value === "boolean"
			? String(value)
			: value,
	);
	return parsed.success ? parsed.data : undefined;
};
const diskName = (value: unknown) => {
	const parsed = DriveTarget.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};
const serverId = (value: unknown) => {
	const parsed = SshServerId.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};
const sessionId = (value: unknown) => {
	const parsed = SessionId.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};

/**
 * `?path=` is the folder shown and `?file=` the file open in the editor (both absolute). `?target=` is the machine whose files
 * these are, `?session=` the terminal session they were opened from (its Files button), and `?disk=` one of its disks instead of
 * its files.
 * `?server=` is the saved ssh server whose files these are; it needs no session.
 * `?instance=` tells the windows of Files apart (a short token the desktop makes for each new window; one that is not a token
 * is dropped, which makes the window the plain one). `?split=` is the folder of the second pane of a split window.
 */
const volumeGroup = (value: unknown) => {
	const parsed = VolumeGroupId.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};
const volumeName = (value: unknown) => {
	const parsed = VolumeRef.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};

const validateFolderSearch = (search: Record<string, unknown>) => {
	const instance = token(search.instance);
	const target = machineName(search.target);
	const disk = target === undefined ? undefined : diskName(search.disk);
	// a disk has no folders: its page names nothing of the files
	const files = disk === undefined;
	return {
		instance,
		path: files ? absolute(search.path) : undefined,
		file: files ? absolute(search.file) : undefined,
		split: files ? absolute(search.split) : undefined,
		target,
		disk,
		// one place at a time: a machine's address never names a server as well
		server: target === undefined ? serverId(search.server) : undefined,
		session: files ? sessionId(search.session) : undefined,
		volumes: undefined as string | undefined,
		volume: undefined as string | undefined,
	};
};

/** A volume page names nothing of the files: `path` is the folder inside the volume. */
const validateFilesSearch = (search: Record<string, unknown>) => {
	const volumes = volumeGroup(search.volumes);
	const volume = volumeName(search.volume);
	const folders = validateFolderSearch(search);
	if (volumes === undefined && volume === undefined) return folders;
	const path = VolumePath.safeParse(search.path);
	return {
		instance: folders.instance,
		path: volume !== undefined && path.success ? path.data : undefined,
		file: undefined,
		split: undefined,
		target: undefined,
		disk: undefined,
		server: undefined,
		session: undefined,
		volumes,
		volume,
	};
};

/**
 * Files: a window per instance on the desktop (one app on the phone, which ignores the instance). `/files` is its root: the
 * places list on a compact frame, the home folder on a wide one. A folder goes up to the places, a file up to its folder (the
 * row names its own address as the parent of the root, which the navigation reads as "no parent"; the instance stays in every
 * address, so a window's root is its own address). A view opened from a terminal session (its Files button) is a detail of that
 * session: its way up is the session. The classic layout serves the same page (no `windowOnly`): its Terminal has the Files
 * button too.
 */
export const filesPages: AnyPageDef[] = [
	definePage({
		path: "/files",
		app: "files",
		validateSearch: validateFilesSearch,
		windowKey: (_params, search) =>
			search.instance ? `files:${search.instance}` : "files",
		title: (_params, search) => filesTitle(search),
		parent: (_params, search) => {
			const { instance, volumes, volume, path } = search;
			// a folder of a volume goes up to the folder, the volume, its group and the places
			if (volume !== undefined) {
				const up = path === undefined ? undefined : parentOf(path);
				return path === undefined || path === "/"
					? filesAddress({ instance, volumes })
					: filesAddress({
							instance,
							volumes,
							volume,
							path: up === "/" ? undefined : up,
						});
			}
			if (volumes !== undefined || search.disk !== undefined)
				return filesAddress({ instance });
			const view = {
				instance: search.instance,
				target: search.target,
				server: search.server,
				session: search.session,
			};
			if (search.file !== undefined)
				return filesAddress({
					...view,
					path: search.path ?? parentOf(search.file),
				});
			if (search.session !== undefined) return `/terminal/${search.session}`;
			return search.path !== undefined
				? filesAddress({
						instance: search.instance,
						target: search.target,
						server: search.server,
					})
				: filesAddress({ instance: search.instance });
		},
		render: ({ search }) => (
			// The chunk of the browser is fetched when the window opens: a list of grey rows meanwhile, not a black frame.
			<Suspense
				fallback={
					<div className="fb-state" aria-busy="true">
						<Skeleton lines={5} />
					</div>
				}
			>
				<FilesPage
					instance={search.instance}
					path={search.path}
					file={search.file}
					split={search.split}
					target={search.target}
					disk={search.disk}
					server={search.server}
					session={search.session}
					volumes={search.volumes}
					volume={search.volume}
				/>
			</Suspense>
		),
	}),
];

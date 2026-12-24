import {
	groupVolumePlaces,
	type VolumePlace,
	volumeGroupId,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useWindow } from "@/lib/window";
import { useOpenGroups } from "../groups";
import { type FilesView, filesAddress } from "../href";
import { FolderState } from "../parts/FolderState";
import { baseName } from "../paths";
import { OwnPlacesNav, ServersNav } from "../places";
import { useFilesSidebarSlot } from "../sidebar-slot";
import {
	placesTrouble,
	readOldVolumePlaces,
	useVolumePlaces,
	useVolumesOn,
} from "./queries";
import { VolumeGroupView } from "./VolumeGroupView";
import { VolumeView } from "./VolumeView";

/**
 * The volume pages of the Files app (`?volumes=` a group, `?volume=` one volume and `path` in it), with this server's places
 * in the sidebar column. Nothing is read from a volume before the list of them says it is one that is opened.
 */
export function VolumesPlace({ view }: { view: FilesView }) {
	const router = useRouter();
	const host = useAppHost();
	const wide = useWideLayout();
	const win = useWindow();
	const slot = useFilesSidebarSlot(win?.id);
	const sidebarSlot = host?.kind === "window" && wide ? slot : undefined;
	const on = useVolumesOn();
	const places = useVolumePlaces();
	const groups = useOpenGroups();
	const queryClient = useQueryClient();
	// another group or volume is a look at the list again
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each of them
	useEffect(() => {
		if (on) readOldVolumePlaces(queryClient);
	}, [view.volumes, view.volume]);

	const go = (to: Omit<FilesView, "instance">) =>
		router.history.replace(filesAddress({ instance: view.instance, ...to }));
	const back = () => go({});
	const toVolumes = () => {
		groups.set("volumes", true);
		go({});
	};

	const place =
		view.volume === undefined
			? undefined
			: places.data?.find((p) => p.name === view.volume);
	const groupId = view.volumes ?? (place && volumeGroupId(place));
	const group = groupVolumePlaces(places.data ?? []).find(
		(g) => g.id === (place ? volumeGroupId(place) : groupId),
	);
	const path = view.path ?? "/";
	const openVolume = (p: VolumePlace) =>
		go(
			p.folder
				? { path: p.folder }
				: { volumes: volumeGroupId(p), volume: p.name },
		);

	// a volume that is a folder is that folder, however its address was reached
	const folder = place?.folder ?? undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for the folder
	useEffect(() => {
		if (folder !== undefined) go({ path: folder });
	}, [folder]);

	// The title is the volume's label, never its random name.
	const name = place?.label ?? group?.name;
	useScreen(
		name === undefined
			? null
			: host?.kind === "phone"
				? { title: place && path !== "/" ? baseName(path) : name }
				: { title: `Files: ${name}` },
	);

	const state = (title: string, text?: string, actions?: ReactNode) => (
		<FolderState state="error" title={title} text={text} actions={actions} />
	);
	const toVolumesButton = (
		<Button size="sm" icon="arrow-left" onClick={toVolumes}>
			Back to Volumes
		</Button>
	);
	const body = () => {
		if (on === false)
			return state(
				"Volumes are not available here",
				undefined,
				<Button size="sm" icon="arrow-left" onClick={back}>
					Back to your files
				</Button>,
			);
		if (!places.data) {
			if (!places.isError) return <FolderState state="loading" />;
			const trouble = placesTrouble(places.error);
			return state(
				trouble.title,
				trouble.text,
				<Button size="sm" onClick={() => void places.refetch()}>
					Try again
				</Button>,
			);
		}
		if (view.volume !== undefined) {
			if (!place || !group)
				return state("This volume is gone", undefined, toVolumesButton);
			if (place.folder) return null;
			if (place.closed)
				return state(
					"This volume cannot be opened from Files",
					place.closed,
					toVolumesButton,
				);
			return (
				<VolumeView
					key={place.name}
					place={place}
					group={group}
					path={path}
					onOpen={(to) =>
						go({
							volumes: group.id,
							volume: place.name,
							path: to === "/" ? undefined : to,
						})
					}
					onGroup={() => go({ volumes: group.id })}
					onVolumes={toVolumes}
					onBack={back}
				/>
			);
		}
		if (!group)
			return state("These volumes are gone", undefined, toVolumesButton);
		return (
			<VolumeGroupView
				group={group}
				onOpen={openVolume}
				onVolumes={toVolumes}
				onBack={back}
				onRefresh={() => void places.refetch()}
			/>
		);
	};

	return (
		<>
			{body()}
			{sidebarSlot
				? createPortal(
						<>
							<OwnPlacesNav onOpen={(to) => go({ path: to })} />
							<ServersNav
								current={undefined}
								onOpen={(server) => go({ server })}
							/>
						</>,
						sidebarSlot,
					)
				: null}
		</>
	);
}

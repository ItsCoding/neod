import type { Color, FilePlace } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { useRef } from "react";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import {
	moveFocusOnArrows,
	SidebarHeading,
} from "@/features/native/AppSidebar";
import { errorText } from "@/features/settings/format";
import { useFilesApi } from "./client";
import { filesAddress } from "./href";
import { FilesTargetProvider } from "./target";

/**
 * The places of the files (Home, the host, shares, stacks, images) as the app shows them outside the browser's own bar: the
 * sidebar column of a wide window (buttons that mark the place the folder shown belongs to) and the phone's root screen (a
 * list of links with the folder's path under each name).
 */

const ICONS: Record<FilePlace["id"], IconName> = {
	home: "folder",
	host: "server",
	shares: "hard-drive",
	drives: "plug",
	stacks: "layers",
	images: "cd",
};

/** The place a folder belongs to: the one with the longest path that contains it (Home beats the host). */
export function placeOf(
	path: string | undefined,
	places: readonly FilePlace[],
) {
	if (path === undefined) return undefined;
	let best: FilePlace | undefined;
	for (const place of places) {
		const inside =
			place.path === "/" ||
			path === place.path ||
			path.startsWith(`${place.path}/`);
		if (inside && (best === undefined || place.path.length > best.path.length))
			best = place;
	}
	return best;
}

/** The places in the sidebar column of a wide window. A place that is not there is listed, but cannot be opened. */
export function PlacesNav({
	places,
	current,
	onOpen,
	open,
}: {
	places: readonly FilePlace[];
	current: string | undefined;
	onOpen: (path: string) => void;
	/** A machine whose files are shown: a row of its own after the places, marked as the open one. */
	open?: { label: string; colour?: Color | undefined; onOpen: () => void };
}) {
	const active = placeOf(current, places)?.id;
	const nav = useRef<HTMLElement>(null);
	// The row, heading and focus styles of every app sidebar (`nv-*`), with Up and Down between the places.
	return (
		<nav
			ref={nav}
			className="nx-nav fb-places"
			aria-label="Places"
			onKeyDown={(event) => moveFocusOnArrows(nav.current, event)}
		>
			<div className="nv-sec">
				<SidebarHeading title="Places" />
				{places.map((place) => (
					<button
						key={place.id}
						type="button"
						className={clsx("nv-i", place.id === active && "on")}
						aria-current={place.id === active ? "true" : undefined}
						disabled={!place.available}
						data-nx-focus
						onClick={() => onOpen(place.path)}
					>
						<span className="nv-l">
							<Icon name={ICONS[place.id] ?? "folder"} />
						</span>
						<span className="nv-t">{place.label}</span>
					</button>
				))}
				{open ? (
					<button
						{...colourMark(open.colour)}
						type="button"
						className="nv-i on"
						aria-current="true"
						data-nx-focus
						onClick={open.onOpen}
					>
						<span className="nv-l">
							<Icon name="monitor" />
						</span>
						<span className="nv-t">{open.label}</span>
					</button>
				) : null}
			</div>
		</nav>
	);
}

/**
 * The sidebar column beside a machine's files: this server's own places stay there and can be opened, and the machine is the
 * one marked. It asks for the places outside the machine's target.
 */
export function MachinePlacesNav(props: {
	machine: string;
	onMachine: () => void;
	onOpen: (path: string) => void;
}) {
	return (
		<FilesTargetProvider target={null}>
			<OwnPlacesNav {...props} />
		</FilesTargetProvider>
	);
}

function OwnPlacesNav({
	machine,
	onMachine,
	onOpen,
}: {
	machine: string;
	onMachine: () => void;
	onOpen: (path: string) => void;
}) {
	const api = useFilesApi();
	const colourOf = useMachineColourByName();
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	return (
		<PlacesNav
			places={home.data?.places ?? []}
			current={undefined}
			onOpen={onOpen}
			open={{ label: machine, colour: colourOf(machine), onOpen: onMachine }}
		/>
	);
}

/**
 * The root of the app on a compact frame: the places as a list, each with its path under its name. A place that is not
 * available is shown but is no link. Opening one is the page's business (`onOpen`); the link also carries the address, so a
 * long press or a middle click means what it says.
 */
export function PlacesScreen({ onOpen }: { onOpen: (path: string) => void }) {
	const api = useFilesApi();
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	if (home.isError)
		return (
			<div className="fb-state">
				<Empty
					icon="alert-circle"
					title="Cannot open the files"
					text={errorText(home.error)}
				/>
			</div>
		);
	if (!home.data)
		return (
			<div className="fb-state" aria-busy="true">
				<Skeleton lines={4} />
			</div>
		);
	return (
		<ul className="fb-places-list" aria-label="Places">
			{home.data.places.map((place) => (
				<li key={place.id}>
					{place.available ? (
						<a
							className="fb-place-row"
							href={filesAddress({ path: place.path })}
							onClick={(event) => {
								event.preventDefault();
								onOpen(place.path);
							}}
						>
							<PlaceRow place={place} />
						</a>
					) : (
						<div className="fb-place-row is-off">
							<PlaceRow place={place} />
						</div>
					)}
				</li>
			))}
		</ul>
	);
}

function PlaceRow({ place }: { place: FilePlace }) {
	return (
		<>
			<span className="fb-place-ico">
				<Icon name={ICONS[place.id] ?? "folder"} />
			</span>
			<span className="fb-place-text">
				<b>{place.label}</b>
				<small>{place.path}</small>
			</span>
		</>
	);
}

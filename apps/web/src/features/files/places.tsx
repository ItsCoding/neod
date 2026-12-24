import type { Color, FilePlace } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { useRef } from "react";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { Empty, Skeleton } from "@/components/ui/empty";
import { StatusDot } from "@/components/ui/status-dot";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import {
	moveFocusOnArrows,
	SidebarHeading,
} from "@/features/native/AppSidebar";
import { errorText } from "@/features/settings/format";
import {
	useNow,
	useServers,
	useServersFeature,
} from "@/features/terminal/servers/queries";
import { serverState } from "@/features/terminal/servers/server-state";
import { addressOf } from "@/features/terminal/servers/words";
import { useFilesApi } from "./client";
import { filesAddress } from "./href";
import { FilesTargetProvider, useFilesTarget } from "./target";
import "@/components/box-chip.css";

/**
 * The places of the files (Home, the host, shares, stacks, images) as the app shows them outside the browser's own bar: the
 * sidebar column of a wide window (buttons that mark the place the folder shown belongs to) and the phone's root screen (a
 * list of links with the folder's path under each name). The saved ssh servers are a group of their own in both.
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
 * The sidebar column beside the files of a machine or a saved server: this server's own places stay there and can be opened,
 * and a machine is the one marked (a server is marked in its own group). It asks for the places outside the target.
 */
export function OwnPlacesNav(props: {
	/** The machine whose files are shown. */
	open?: { label: string; onOpen: () => void };
	onOpen: (path: string) => void;
}) {
	return (
		<FilesTargetProvider target={null}>
			<HostPlacesNav {...props} />
		</FilesTargetProvider>
	);
}

function HostPlacesNav({
	open,
	onOpen,
}: {
	open?: { label: string; onOpen: () => void };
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
			open={open ? { ...open, colour: colourOf(open.label) } : undefined}
		/>
	);
}

/** The saved servers with what stands in the way of each, if anything does; none where their screens are not offered. */
function useSavedServers() {
	const on = useServersFeature();
	const servers = useServers(on).data;
	const now = useNow();
	if (!on || !servers) return [];
	return servers.map((server) => {
		const state = serverState(server, servers, now);
		const bad = state.dot === "error" || state.dot === "warn";
		return { server, problem: bad ? state : undefined };
	});
}

/** The saved servers in the sidebar column: each with its colour, and its state where neod cannot reach or use it. */
export function ServersNav({
	current,
	onOpen,
}: {
	/** The server whose files are shown. */
	current: string | undefined;
	onOpen: (id: string) => void;
}) {
	const rows = useSavedServers();
	const nav = useRef<HTMLElement>(null);
	if (rows.length === 0) return null;
	return (
		<nav
			ref={nav}
			className="nx-nav fb-places fb-servers"
			aria-label="Servers"
			onKeyDown={(event) => moveFocusOnArrows(nav.current, event)}
		>
			<div className="nv-sec">
				<SidebarHeading title="Servers" />
				{rows.map(({ server, problem }) => (
					<button
						key={server.id}
						type="button"
						className={clsx("nv-i", server.id === current && "on")}
						aria-current={server.id === current ? "true" : undefined}
						title={problem?.line}
						data-nx-focus
						onClick={() => onOpen(server.id)}
					>
						<span className="nv-l">
							<i className="bx-dot" {...colourMark(server.colour)} />
						</span>
						<span className="nv-t">{server.name}</span>
						{problem ? (
							<>
								<StatusDot kind={problem.dot} />
								<span className="sr-only"> {problem.line}</span>
							</>
						) : null}
					</button>
				))}
			</div>
		</nav>
	);
}

/** The saved servers under the places of the app's root screen. */
function ServersList({ onOpen }: { onOpen: (id: string) => void }) {
	const rows = useSavedServers();
	if (rows.length === 0) return null;
	return (
		<>
			<h2 className="fb-places-head">Servers</h2>
			<ul className="fb-places-list" aria-label="Servers">
				{rows.map(({ server, problem }) => (
					<li key={server.id}>
						<a
							className="fb-place-row"
							href={filesAddress({ server: server.id })}
							onClick={(event) => {
								event.preventDefault();
								onOpen(server.id);
							}}
						>
							<span className="fb-place-ico">
								<i className="bx-dot" {...colourMark(server.colour)} />
							</span>
							<span className="fb-place-text">
								<b>{server.name}</b>
								<small>{problem?.line ?? addressOf(server)}</small>
							</span>
							{problem ? <StatusDot kind={problem.dot} /> : null}
						</a>
					</li>
				))}
			</ul>
		</>
	);
}

/**
 * The root of the app on a compact frame: the places as a list, each with its path under its name. A place that is not
 * available is shown but is no link. Opening one is the page's business (`onOpen`); the link also carries the address, so a
 * long press or a middle click means what it says.
 */
export function PlacesScreen({
	hrefOf,
	onOpen,
	onServer,
}: {
	/** The address of a folder of this place, for a link opened apart. */
	hrefOf: (path: string) => string;
	onOpen: (path: string) => void;
	/** Opens a saved server; the list of them is under this server's own places only. */
	onServer?: (id: string) => void;
}) {
	const api = useFilesApi();
	const target = useFilesTarget();
	const servers =
		onServer && !target ? <ServersList onOpen={onServer} /> : null;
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
	const places = (
		<ul className="fb-places-list" aria-label="Places">
			{home.data.places.map((place) => (
				<li key={place.id}>
					{place.available ? (
						<a
							className="fb-place-row"
							href={hrefOf(place.path)}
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
	return (
		<>
			{places}
			{servers}
		</>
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

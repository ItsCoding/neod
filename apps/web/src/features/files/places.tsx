import type { Color, FilePlace } from "@neo/shared";
import clsx from "clsx";
import {
	type DragEvent,
	Fragment,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { StatusDot } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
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
import { dragStarted, FAVORITE_TYPE, FOLDER_TYPE, MOVE_TYPE } from "./drag";
import { type Favorites, useFavorites } from "./favorites";
import { GroupHead } from "./GroupHead";
import { useOpenGroups } from "./groups";
import { useFilesHome } from "./home";
import { filesAddress } from "./href";
import { baseName, isWithin } from "./paths";
import { type ShareActions, useShareActions } from "./shares";
import { FilesTargetProvider, useFilesTarget } from "./target";
import { VolumesNav } from "./volumes/VolumesNav";
import "@/components/box-chip.css";
import "./files.css";

/**
 * The places of the files as the app shows them outside the browser's own bar: the sidebar column of a wide window and the
 * phone's root screen. This server's own are grouped (Favorites, Locations, Apps, System); a machine's and a saved server's
 * are a plain list. The saved ssh servers are a group of their own in both.
 */

const PLAIN_ICONS: Record<string, IconName> = {
	home: "folder",
	host: "server",
	shares: "hard-drive",
	stacks: "layers",
	images: "cd",
};

const GROUP_ICONS: Record<string, IconName> = {
	host: "server",
	shares: "hard-drive",
	stacks: "layers",
	"neo-docker": "container",
	images: "cd",
	"home-share": "database",
	"neo-share": "database",
};

const FOLDER_ICONS: Record<string, IconName> = {
	Documents: "file-text",
	Downloads: "download",
	Pictures: "camera",
	"iCloud Drive": "cloud",
};

export function placeIcon(place: FilePlace): IconName {
	if (place.group === "favorites")
		return place.id === "home"
			? "home"
			: (FOLDER_ICONS[baseName(place.path)] ?? "folder");
	if (place.id.startsWith("share:")) return "database";
	if (place.id.startsWith("drive:")) return "usb";
	return GROUP_ICONS[place.id] ?? "folder";
}

const GROUPS: { id: FilePlace["group"]; title: string }[] = [
	{ id: "favorites", title: "Favorites" },
	{ id: "locations", title: "Locations" },
	{ id: "apps", title: "Apps" },
	{ id: "system", title: "System" },
];

/** The groups that have a place (Favorites is always one: folders are dragged onto it), each with its places. */
export function groupsOf(places: readonly FilePlace[]) {
	return GROUPS.map((group) => ({
		...group,
		rows: places.filter((place) => place.group === group.id),
	})).filter((group) => group.id === "favorites" || group.rows.length > 0);
}

/** The place a folder belongs to: the one with the longest path that contains it (Home beats the host). */
export function placeOf(
	path: string | undefined,
	places: readonly FilePlace[],
) {
	if (path === undefined) return undefined;
	let best: FilePlace | undefined;
	for (const place of places) {
		if (
			isWithin(path, place.path) &&
			(best === undefined || place.path.length > best.path.length)
		)
			best = place;
	}
	return best;
}

/** A switch between the places where there is no sidebar: grouped as the sidebar is. */
export function PlaceSelect({
	places,
	grouped,
	current,
	onOpen,
}: {
	places: readonly FilePlace[];
	grouped: boolean;
	/** The folder shown: its place is the chosen one. */
	current: string | undefined;
	onOpen: (path: string) => void;
}) {
	const option = (place: FilePlace) => (
		<option key={place.id} value={place.id} disabled={!place.available}>
			{place.label}
		</option>
	);
	return (
		<div className="select">
			<select
				className="control"
				aria-label="Place"
				value={placeOf(current, places)?.id ?? ""}
				onChange={(event) => {
					const place = places.find((p) => p.id === event.target.value);
					if (place) onOpen(place.path);
				}}
			>
				{grouped
					? groupsOf(places).map((group) => (
							<optgroup key={group.id} label={group.title}>
								{group.rows.map(option)}
							</optgroup>
						))
					: places.map(option)}
			</select>
		</div>
	);
}

/** Connect, Disconnect or Eject beside a share or a drive. */
function DetachButton({
	place,
	shares,
}: {
	place: FilePlace;
	shares: ShareActions;
}) {
	if (!place.detach) return null;
	const [label, icon, run] = !place.detach.connected
		? (["Connect", "plug", shares.connect] as const)
		: place.detach.kind === "drive"
			? (["Eject", "eject", shares.eject] as const)
			: (["Disconnect", "eject", shares.disconnect] as const);
	return (
		<button
			type="button"
			className={clsx("fg-act", !place.detach.connected && "is-always")}
			title={shares.refused ?? `${label} ${place.label}`}
			aria-label={`${label} ${place.label}`}
			disabled={shares.busy !== undefined || shares.refused !== null}
			onClick={() => void run(place)}
		>
			<Icon name={icon} size="sm" />
		</button>
	);
}

/** Where a drop would put a folder among the favorites. */
interface Spot {
	/** The row under the pointer, if it is one. */
	path?: string;
	after: boolean;
	at: number;
}

/** Folders (rows, tree folders) dragged onto Favorites, and favorites dragged within them. */
function useFavoriteDrop(
	favorites: Favorites | undefined,
	rows: readonly FilePlace[],
) {
	const [spot, setSpot] = useState<Spot | null>(null);
	useEffect(() => {
		const end = () => setSpot(null);
		window.addEventListener("dragend", end);
		return () => window.removeEventListener("dragend", end);
	}, []);
	const takes = (event: DragEvent) => {
		const types = event.dataTransfer.types;
		if (types.includes(FAVORITE_TYPE)) return true;
		return (
			(types.includes(MOVE_TYPE) || types.includes(FOLDER_TYPE)) &&
			(dragStarted()?.folders?.length ?? 0) > 0
		);
	};
	const spotOf = (event: DragEvent): Spot => {
		const row = (event.target as Element).closest<HTMLElement>("[data-fav]");
		const index = rows.findIndex((p) => p.path === row?.dataset.fav);
		if (!row || index < 0) return { after: false, at: rows.length };
		const box = row.getBoundingClientRect();
		const after = event.clientY > box.top + box.height / 2;
		return { path: row.dataset.fav, after, at: index + (after ? 1 : 0) };
	};
	if (!favorites) return { spot: null, handlers: {} };
	return {
		spot,
		handlers: {
			onDragOver: (event: DragEvent) => {
				if (!takes(event)) return;
				event.preventDefault();
				setSpot(spotOf(event));
			},
			onDragLeave: (event: DragEvent) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null))
					setSpot(null);
			},
			onDrop: (event: DragEvent) => {
				if (!takes(event)) return;
				event.preventDefault();
				setSpot(null);
				const { at } = spotOf(event);
				const favorite = event.dataTransfer.types.includes(FAVORITE_TYPE)
					? event.dataTransfer.getData(FAVORITE_TYPE)
					: undefined;
				if (favorite === undefined)
					favorites.add(dragStarted()?.folders ?? [], at);
				else if (rows.some((p) => p.path === favorite))
					favorites.add([favorite], at);
			},
		},
	};
}

/** The places in the sidebar column of a wide window. */
export function PlacesNav({
	places,
	current,
	onOpen,
	favorites,
	shares,
	volumes,
	open,
}: {
	places: readonly FilePlace[];
	current: string | undefined;
	onOpen: (path: string) => void;
	/** This server's places, grouped; left out, the places are a plain list (a machine's, a saved server's). */
	favorites?: Favorites;
	/** Connect, Disconnect and Eject beside the shares and drives. */
	shares?: ShareActions;
	/** The group "Volumes", which goes between Apps and System. */
	volumes?: ReactNode;
	/** A machine whose files are shown: a row of its own after the places, marked as the open one. */
	open?: { label: string; colour?: Color | undefined; onOpen: () => void };
}) {
	const active = placeOf(current, places)?.id;
	const nav = useRef<HTMLElement>(null);
	const groups = useOpenGroups();
	const toast = useToast();
	const favoriteRows = places.filter((p) => p.group === "favorites");
	const drop = useFavoriteDrop(favorites, favoriteRows);
	const [said, setSaid] = useState("");
	// a row that was moved with the keyboard keeps the focus, wherever the list draws it next
	const moved = useRef<string>(undefined);
	useEffect(() => {
		const path = moved.current;
		if (path === undefined) return;
		const row = [
			...(nav.current?.querySelectorAll<HTMLElement>("[data-fav]") ?? []),
		].find((el) => el.dataset.fav === path);
		const button = row?.querySelector<HTMLElement>(".nv-i");
		if (button && button !== document.activeElement) button.focus();
	});

	const reorder = (event: KeyboardEvent, place: FilePlace) => {
		if (!favorites || !event.altKey) return;
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		event.stopPropagation();
		const by = event.key === "ArrowUp" ? -1 : 1;
		const to = favoriteRows.findIndex((p) => p.path === place.path) + by;
		if (to < 0 || to >= favoriteRows.length) return;
		moved.current = place.path;
		favorites.step(place.path, by);
		setSaid(
			`${place.label} is now ${to + 1} of ${favoriteRows.length} in Favorites`,
		);
	};

	const row = (place: FilePlace, icon: IconName) => (
		<button
			type="button"
			className={clsx("nv-i", place.id === active && "on")}
			aria-current={place.id === active ? "true" : undefined}
			aria-disabled={place.available ? undefined : true}
			title={place.reason ?? undefined}
			data-nx-focus
			onClick={() =>
				place.available
					? onOpen(place.path)
					: toast(`${place.reason ?? "Not available"}.`, { kind: "info" })
			}
		>
			<span className="nv-l">
				<Icon name={icon} />
			</span>
			<span className="nv-t">
				{place.label}
				{place.reason ? <small className="fg-why">{place.reason}</small> : null}
			</span>
		</button>
	);

	const groupRow = (place: FilePlace) => {
		const favorite = favorites && place.group === "favorites";
		const off = !place.available;
		return favorite ? (
			// biome-ignore lint/a11y/noStaticElementInteractions: the drag and Alt+Up/Down of the button inside
			<div
				key={`fav:${place.path}`}
				className={clsx(
					"fg-row",
					off && "is-off",
					drop.spot?.path === place.path &&
						(drop.spot.after ? "fg-after" : "fg-before"),
				)}
				data-fav={place.path}
				// Alt and Up or Down reorder here; the desktop leaves them alone.
				data-wm-alt-keys
				draggable
				onDragStart={(event) => {
					event.dataTransfer.effectAllowed = "move";
					event.dataTransfer.setData(FAVORITE_TYPE, place.path);
				}}
				onKeyDown={(event) => reorder(event, place)}
			>
				{row(place, placeIcon(place))}
				{place.id === "home" ? null : (
					<button
						type="button"
						className="fg-act"
						title="Remove from Favorites"
						aria-label={`Remove ${place.label} from Favorites`}
						onClick={() =>
							favorites.remove({ path: place.path, label: place.label })
						}
					>
						<Icon name="x" size="sm" />
					</button>
				)}
			</div>
		) : (
			<div key={place.id} className={clsx("fg-row", off && "is-off")}>
				{row(place, placeIcon(place))}
				{shares ? <DetachButton place={place} shares={shares} /> : null}
			</div>
		);
	};

	const machine = open ? (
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
	) : null;

	// The row and focus styles of every app sidebar (`nv-*`), with Up and Down between the places.
	return (
		<nav
			ref={nav}
			className="nx-nav fb-places"
			aria-label="Places"
			onKeyDown={(event) => moveFocusOnArrows(nav.current, event)}
		>
			{favorites ? (
				<>
					{groupsOf(places).map((group) => (
						<Fragment key={group.id}>
							{group.id === "system" ? volumes : null}
							<div
								className={clsx(
									"nv-sec",
									group.id === "favorites" && drop.spot && "fg-drop",
								)}
								{...(group.id === "favorites" ? drop.handlers : {})}
							>
								<div className="nv-h">
									<GroupHead
										id={group.id}
										title={group.title}
										open={groups.open[group.id]}
										onToggle={groups.set}
									/>
								</div>
								{groups.open[group.id] ? group.rows.map(groupRow) : null}
							</div>
						</Fragment>
					))}
					{places.some((p) => p.group === "system") ? null : volumes}
					{machine ? (
						<div className="nv-sec">
							<div className="nv-h">
								<GroupHead
									id="machines"
									title="Machines"
									open={groups.open.machines}
									onToggle={groups.set}
								/>
							</div>
							{groups.open.machines ? machine : null}
						</div>
					) : null}
				</>
			) : (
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
								<Icon name={PLAIN_ICONS[place.id] ?? "folder"} />
							</span>
							<span className="nv-t">{place.label}</span>
						</button>
					))}
					{machine}
				</div>
			)}
			<span className="sr-only" role="status">
				{said}
			</span>
		</nav>
	);
}

/** The sidebar's places of the files the browser is on, with what can be done to them there. */
export function PlacesSidebar({
	current,
	onOpen,
	open,
}: {
	current: string | undefined;
	onOpen: (path: string) => void;
	open?: { label: string; colour?: Color | undefined; onOpen: () => void };
}) {
	const home = useFilesHome();
	const favorites = useFavorites();
	const shares = useShareActions({
		onGone: (path) => {
			if (current !== undefined && home.data && isWithin(current, path))
				onOpen(home.data.home);
		},
	});
	const grouped = home.data?.favorites !== undefined;
	return (
		<>
			<PlacesNav
				places={home.data?.places ?? []}
				current={current}
				onOpen={onOpen}
				favorites={grouped ? favorites : undefined}
				shares={grouped ? shares : undefined}
				volumes={grouped ? <VolumesNav /> : undefined}
				open={open}
			/>
			{shares.dialog}
		</>
	);
}

/**
 * The sidebar column beside the files of a machine or a saved server: this server's own places stay there and can be opened,
 * and a machine is the one marked (a server is marked in its own group). It asks for the places outside the target.
 */
export function OwnPlacesNav({
	open,
	onOpen,
}: {
	/** The machine whose files are shown. */
	open?: { label: string; onOpen: () => void };
	onOpen: (path: string) => void;
}) {
	const colourOf = useMachineColourByName();
	return (
		<FilesTargetProvider target={null}>
			<PlacesSidebar
				current={undefined}
				onOpen={onOpen}
				open={open ? { ...open, colour: colourOf(open.label) } : undefined}
			/>
		</FilesTargetProvider>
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
	const groups = useOpenGroups();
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
				<div className="nv-h">
					<GroupHead
						id="servers"
						title="Servers"
						open={groups.open.servers}
						onToggle={groups.set}
					/>
				</div>
				{(groups.open.servers ? rows : []).map(({ server, problem }) => (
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
	const groups = useOpenGroups();
	if (rows.length === 0) return null;
	return (
		<section className="fg-sec">
			<div className="nv-h">
				<GroupHead
					id="servers"
					title="Servers"
					open={groups.open.servers}
					onToggle={groups.set}
				/>
			</div>
			{groups.open.servers ? (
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
			) : null}
		</section>
	);
}

/**
 * The root of the app on a compact frame: the places as a list, each with its path under its name. A place that is not
 * available is shown with the reason and is no link. Opening one is the page's business (`onOpen`); the link also carries
 * the address, so a long press or a middle click means what it says.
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
	const target = useFilesTarget();
	const groups = useOpenGroups();
	const favorites = useFavorites();
	const shares = useShareActions();
	const [editing, setEditing] = useState(false);
	const servers =
		onServer && !target ? <ServersList onOpen={onServer} /> : null;
	const home = useFilesHome();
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
	const grouped = home.data.favorites !== undefined;
	const link = (place: FilePlace, icon: IconName) =>
		place.available ? (
			<a
				className="fb-place-row"
				href={hrefOf(place.path)}
				onClick={(event) => {
					event.preventDefault();
					onOpen(place.path);
				}}
			>
				<PlaceRow place={place} icon={icon} />
			</a>
		) : (
			<div className="fb-place-row is-off">
				<PlaceRow place={place} icon={icon} />
			</div>
		);
	if (!grouped)
		return (
			<>
				<ul className="fb-places-list" aria-label="Places">
					{home.data.places.map((place) => (
						<li key={place.id}>
							{link(place, PLAIN_ICONS[place.id] ?? "folder")}
						</li>
					))}
				</ul>
				{servers}
			</>
		);
	const row = (place: FilePlace, index: number, count: number) => {
		const favorite = place.group === "favorites";
		const move = (by: -1 | 1) => (
			<button
				type="button"
				className="fg-act is-always"
				aria-label={`Move ${place.label} ${by < 0 ? "up" : "down"}`}
				disabled={by < 0 ? index === 0 : index === count - 1}
				onClick={() => favorites.step(place.path, by)}
			>
				<Icon name={by < 0 ? "arrow-up" : "arrow-down"} size="sm" />
			</button>
		);
		return (
			<li key={favorite ? `fav:${place.path}` : place.id} className="fg-prow">
				{link(place, placeIcon(place))}
				{favorite && editing ? (
					<>
						{move(-1)}
						{move(1)}
						{place.id === "home" ? (
							<span className="fg-act is-always" />
						) : (
							<button
								type="button"
								className="fg-act is-always"
								aria-label={`Remove ${place.label} from Favorites`}
								onClick={() =>
									favorites.remove({ path: place.path, label: place.label })
								}
							>
								<Icon name="x" size="sm" />
							</button>
						)}
					</>
				) : (
					<DetachButton place={place} shares={shares} />
				)}
			</li>
		);
	};
	return (
		<div className="fg-screen">
			{groupsOf(home.data.places).map((group) => (
				<Fragment key={group.id}>
					{group.id === "system" ? <VolumesNav screen /> : null}
					<section className="fg-sec">
						<div className="nv-h">
							<GroupHead
								id={group.id}
								title={group.title}
								open={groups.open[group.id]}
								onToggle={groups.set}
							/>
							{group.id === "favorites" && groups.open.favorites ? (
								<Button
									variant="ghost"
									size="sm"
									onClick={() => setEditing(!editing)}
								>
									{editing ? "Done" : "Edit"}
								</Button>
							) : null}
						</div>
						{groups.open[group.id] ? (
							<ul className="fb-places-list" aria-label={group.title}>
								{group.rows.map((place, i) => row(place, i, group.rows.length))}
							</ul>
						) : null}
					</section>
				</Fragment>
			))}
			{home.data.places.some((p) => p.group === "system") ? null : (
				<VolumesNav screen />
			)}
			{servers}
			{shares.dialog}
		</div>
	);
}

function PlaceRow({ place, icon }: { place: FilePlace; icon: IconName }) {
	return (
		<>
			<span className="fb-place-ico">
				<Icon name={icon} />
			</span>
			<span className="fb-place-text">
				<b>{place.label}</b>
				<small>{place.reason ?? place.path}</small>
			</span>
		</>
	);
}

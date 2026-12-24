import type { FileEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type MutableRefObject,
	type ReactNode,
	type SyntheticEvent,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { Tip } from "@/components/ui/tooltip";
import { useAccess } from "@/features/access/useAccess";
import { detectPlatform } from "@/features/desktop/keyboard";
import { ShareLinkDialog } from "@/features/drop/ShareLinkDialog";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useWindow, useWindowCloseGuard } from "@/lib/window";
import { useFilesApi } from "./client";
import { DiscardDialog } from "./dialogs";
import { FilesBrowser } from "./FilesBrowser";
import { type FilesView, filesAddress, filesTitle } from "./href";
import { MachinesPlaceContext } from "./machines/context";
import { MachineDiskPlace } from "./machines/MachineDiskPlace";
import { MachineState } from "./machines/MachineState";
import { focusRowNext, useMachineAccess } from "./machines/queries";
import { FolderState } from "./parts/FolderState";
import { baseName, parentOf } from "./paths";
import { PlaceSidebar, PlacesScreen } from "./places";
import { RemoteBanner } from "./RemoteBanner";
import {
	type MachinePlace,
	type ServerPlace,
	useMachinePlace,
	useServerPlace,
} from "./remote";
import { useFilesSidebarSlot } from "./sidebar-slot";
import { FilesTargetProvider } from "./target";
import { useTerminalCd } from "./terminal-bridge";
import { VolumesPlaceContext } from "./volumes/context";
import { VolumesPlace } from "./volumes/VolumesPlace";

export { filesHref } from "./href";

const DIRTY_MESSAGE =
	"The file you are editing has unsaved changes. Closing the window drops them.";
const UPLOAD_MESSAGE =
	"An upload is still running. Closing the window cancels it.";

/** Tells the page the name of the server or machine it shows, for the window's title. */
function PlaceTitle({
	name,
	onName,
}: {
	name: string;
	onName: (name: string) => void;
}) {
	useEffect(() => onName(name), [name, onName]);
	return null;
}

/** Where "Open terminal" of a machine goes; not offered where this network has no terminals. */
function useNewTerminal() {
	const hidden = useAccess()?.levels?.shells === "hidden";
	return (machine: string) =>
		hidden ? undefined : `/terminal/new?target=${machine}`;
}

/** The banner of a machine's files, with what the files calls know: who reads them, and whether this device only watches. */
function MachineBanner({
	place,
	path,
	onBack,
}: {
	place: MachineReady;
	path: string;
	onBack: () => void;
}) {
	const api = useFilesApi();
	const colour = useMachineColourByName()(place.files.machine);
	const newTerminal = useNewTerminal();
	// the browser below asks the same question: one answer serves both
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const deleted = place.problem?.line.endsWith("was deleted") === true;
	// who reads the files now: the access can be set up anew, with another account, while they are open
	const access = useMachineAccess(place.files.machine, !deleted);
	// after the banner's own effect took the focus: a banner drawn later (the phone's places) leaves it where it is
	const { focus, tookFocus } = place;
	useEffect(() => {
		if (focus) tookFocus();
	}, [focus, tookFocus]);
	return (
		<RemoteBanner
			target={place.files.machine}
			address={place.row?.ip ?? place.view.address ?? undefined}
			user={access?.user ?? home.data?.user ?? place.view.user ?? undefined}
			colour={colour}
			viewOnly={place.files.readOnly === true}
			problem={
				place.problem ??
				(place.viewOnly
					? { line: place.viewOnly, text: place.viewOnly }
					: undefined)
			}
			session={place.session}
			newTerminal={deleted ? undefined : newTerminal(place.files.machine)}
			focus={place.focus}
			path={path}
			onBack={onBack}
		/>
	);
}

type MachineReady = Extract<MachinePlace, { status: "ready" }>;

/**
 * The files of a machine: `children` with the browser's calls pointed at it, or what stands there instead: that neod is
 * asking it, why it cannot show its files (with the one thing that helps), or why it is not opened at all. The sidebar
 * stays beside each of them.
 */
function MachineFilesView({
	name,
	session,
	sidebarSlot,
	onOwnPlace,
	onServer,
	onBack,
	children,
}: {
	name: string;
	session: string | undefined;
	sidebarSlot: HTMLElement | null | undefined;
	onOwnPlace: (path?: string) => void;
	onServer: (id: string) => void;
	/** "Back to your files" from the page of a machine's state: the machine's UUID, for its row to get the focus. */
	onBack: (id?: string) => void;
	children: (place: MachineReady) => ReactNode;
}) {
	const place = useMachinePlace(name, session);
	const host = useAppHost();
	const where = useContext(MachinesPlaceContext);
	const colourOf = useMachineColourByName();
	const newTerminal = useNewTerminal();
	// Until neod has said which machine this is, the window does not carry a title that reads as this server's.
	useScreen(
		place.status === "ready"
			? null
			: place.status === "state"
				? {
						title:
							host?.kind === "phone"
								? place.view.name
								: filesTitle({ target: place.view.name }),
					}
				: { title: "Files" },
	);
	if (place.status === "ready")
		return (
			<FilesTargetProvider target={place.files}>
				{children(place)}
			</FilesTargetProvider>
		);
	const sidebar =
		host?.kind === "window" && sidebarSlot
			? createPortal(
					<PlaceSidebar
						onOpen={onOwnPlace}
						onServer={onServer}
						onMachine={place.status === "state" ? place.retry : undefined}
					/>,
					sidebarSlot,
				)
			: null;
	if (place.status === "loading")
		return (
			<>
				<FolderState state="loading" />
				{sidebar}
			</>
		);
	if (place.status === "refused")
		return (
			<>
				<FolderState
					state="error"
					title={`Cannot open the files of ${name}`}
					text={place.reason}
					actions={
						<>
							{place.retry ? (
								<Button size="sm" icon="refresh" onClick={place.retry}>
									Try again
								</Button>
							) : null}
							<Button size="sm" icon="arrow-left" onClick={() => onBack()}>
								Back to your files
							</Button>
						</>
					}
				/>
				{sidebar}
			</>
		);
	const { view } = place;
	return (
		<>
			<div className="fb-slot">
				<RemoteBanner
					target={view.name}
					address={place.row?.ip ?? view.address ?? undefined}
					user={view.user ?? undefined}
					colour={colourOf(view.name)}
					newTerminal={newTerminal(view.name)}
					path="/"
					onBack={() => onBack(view.id)}
				/>
				<MachineState
					view={view}
					row={place.row}
					box={place.box}
					machines={place.machines}
					checking={place.checking}
					starting={place.starting}
					refusal={place.refusal}
					onRetry={place.retry}
					onStart={place.start}
					onDisk={(disk) => where?.open(view.name, disk)}
				/>
			</div>
			{sidebar}
		</>
	);
}

/**
 * The Files app's page (native UI 9.5): the file browser at the address's folder and open file, or, on a compact frame
 * (a narrow window, the phone) with nothing in the address, the places list that is the app's root. Changing the folder or
 * opening a file replaces the address (the window keeps its key), and closing asks first while the editor holds unsaved
 * text or an upload is running. With `target` it is the remote view: the files of a machine (with `session`, opened by the
 * Terminal's Files button), under a banner that says which machine this is, and with `disk` the page of one of its disks.
 * With `server` it is the files of a saved ssh server, under the same banner.
 */
export function FilesPage(view: FilesView) {
	const router = useRouter();
	// The browser on screen holds unsaved text or a running upload, which a fresh browser would drop.
	const busy = useRef(false);
	const kept = useRef(view);
	// Every way to another place changes this page's address, so here is where it is held back: the phone's Back and dock, a
	// Files button elsewhere, the sidebar, the banner, the browser's own history.
	const held = busy.current && browserOf(view) !== browserOf(kept.current);
	if (!held) kept.current = view;
	const shown = kept.current;
	const hrefOf = (volumes: string) =>
		filesAddress({ instance: shown.instance, volumes });
	const machineHref = (target: string, disk?: string) =>
		filesAddress({ instance: shown.instance, target, disk });
	// Starting over at the machine the address names, when the files on screen are of another one with that name: the
	// count goes up once the address is the bare one, so the new browser starts at its home and not at the old folder.
	const round = useRef(0);
	const startingOver = useRef(false);
	const [, redraw] = useState(0);
	if (
		startingOver.current &&
		shown.path === undefined &&
		shown.file === undefined
	) {
		startingOver.current = false;
		round.current += 1;
	}
	const again = (name: string) => {
		startingOver.current = true;
		router.history.replace(machineHref(name));
		// the address may have been the bare one already
		redraw((count) => count + 1);
	};
	return (
		<VolumesPlaceContext.Provider
			value={{
				group: shown.volumes,
				hrefOf,
				open: (group) => router.history.replace(hrefOf(group)),
			}}
		>
			<MachinesPlaceContext.Provider
				value={{
					name: shown.target,
					disk: shown.disk,
					hrefOf: machineHref,
					open: (name, disk) => router.history.replace(machineHref(name, disk)),
					again,
				}}
			>
				{isVolumePage(shown) ? (
					<VolumesPlace view={shown} />
				) : shown.target !== undefined && shown.disk !== undefined ? (
					<MachineDiskPlace key={browserOf(shown)} view={shown} />
				) : (
					<FilesScreens
						key={`${browserOf(shown)}|${round.current}`}
						{...shown}
						busy={busy}
						wanted={held ? view : undefined}
					/>
				)}
			</MachinesPlaceContext.Provider>
		</VolumesPlaceContext.Provider>
	);
}

const isVolumePage = (view: FilesView) =>
	view.volumes !== undefined || view.volume !== undefined;

/**
 * The host's, a machine's and a server's files are different browsers, and the volume and disk pages are none of them:
 * switching between them starts a fresh one.
 */
const browserOf = (view: FilesView) =>
	`${view.target}|${view.disk}|${view.server}|${view.session}|${isVolumePage(view)}`;

/**
 * The files of a saved server: `children` with the browser's calls pointed at it and its banner's facts, or, where neod does
 * not open them, why. The sidebar stays beside a refusal, so the own places and the other servers are one click away.
 */
function ServerFilesView({
	id,
	session,
	sidebarSlot,
	onOwnPlace,
	onServer,
	children,
}: {
	id: string;
	session: string | undefined;
	sidebarSlot: HTMLElement | null | undefined;
	onOwnPlace: (path?: string) => void;
	onServer: (id: string) => void;
	children: (place: Extract<ServerPlace, { status: "ready" }>) => ReactNode;
}) {
	const place = useServerPlace(id, session);
	const go = useGo();
	const host = useAppHost();
	const name =
		place.status === "ready"
			? place.server.name
			: place.status === "refused"
				? place.name
				: undefined;
	// Until the list says which server this is, the window does not carry a title that reads as the host's.
	useScreen(
		place.status === "ready"
			? null
			: { title: name ? filesTitle({ target: name }) : "Files" },
	);
	if (place.status === "loading") return null;
	if (place.status === "refused")
		return (
			<>
				<div className="fb-state">
					<Empty
						icon="alert-circle"
						title={`Cannot open the files of ${name ?? "this server"}`}
						text={place.reason}
						actions={
							<>
								{place.subject ? (
									<Button
										size="sm"
										variant="primary"
										icon="server"
										onClick={() =>
											go(`/terminal/servers?server=${place.subject}`)
										}
									>
										Server settings
									</Button>
								) : null}
								<Button
									size="sm"
									icon="arrow-left"
									onClick={() => onOwnPlace()}
								>
									Back to your files
								</Button>
							</>
						}
					/>
				</div>
				{host?.kind === "window" && sidebarSlot
					? createPortal(
							<PlaceSidebar
								onOpen={onOwnPlace}
								server={id}
								onServer={onServer}
							/>,
							sidebarSlot,
						)
					: null}
			</>
		);
	return (
		<FilesTargetProvider target={place.files}>
			{children(place)}
		</FilesTargetProvider>
	);
}

function FilesScreens({
	instance,
	path,
	file,
	split,
	target,
	session,
	server,
	busy,
	wanted,
}: FilesView & {
	busy: MutableRefObject<boolean>;
	/** The address of another place that was asked for while this one is busy. */
	wanted: FilesView | undefined;
}) {
	const router = useRouter();
	const host = useAppHost();
	const wide = useWideLayout();
	const win = useWindow();
	const go = useGo();
	const terminalCd = useTerminalCd(session);
	const slot = useFilesSidebarSlot(win?.id);
	const toast = useToast();
	// Two panes when the window is split (`split` in the address); "a" is the first, with the folder and the open file of the
	// address, "b" the second. Only the Files app window splits: not the phone, not the classic layout.
	const splitOn = split !== undefined && host?.kind === "window";
	// The pane last clicked or focused: the sidebar and its places and tree work on it.
	const [active, setActive] = useState<"a" | "b">("a");
	// Unsaved text and running uploads in either pane keep the window from closing silently.
	const [dirtyIn, setDirtyIn] = useState({ a: false, b: false });
	const [uploadingIn, setUploadingIn] = useState({ a: false, b: false });
	const dirty = dirtyIn.a || dirtyIn.b;
	const uploading = uploadingIn.a || uploadingIn.b;
	const setDirtyA = useCallback(
		(on: boolean) => setDirtyIn((was) => ({ ...was, a: on })),
		[],
	);
	const setDirtyB = useCallback(
		(on: boolean) => setDirtyIn((was) => ({ ...was, b: on })),
		[],
	);
	const setUploadingA = useCallback(
		(on: boolean) => setUploadingIn((was) => ({ ...was, a: on })),
		[],
	);
	const setUploadingB = useCallback(
		(on: boolean) => setUploadingIn((was) => ({ ...was, b: on })),
		[],
	);
	// The file open in the second pane (not kept in the address): named when closing the split would drop unsaved text.
	const [fileB, setFileB] = useState<string | null>(null);
	// Closing the split would drop unsaved text: the file it is in, and whether the first pane (which then shows the second
	// pane's folder) has to start afresh because its own text goes too.
	const [closingSplit, setClosingSplit] = useState<{
		name: string;
		freshFirst: boolean;
	} | null>(null);
	// Changes when the first pane starts afresh (its text was discarded along with the split).
	const [firstKey, setFirstKey] = useState(0);
	// The foot of the window where the upload trays of a split's panes meet (null until it is on screen).
	const [traySlot, setTraySlot] = useState<HTMLDivElement | null>(null);
	// Switching to another place starts a fresh browser, which would drop unsaved text: the way there, while the question
	// is open.
	const [leaving, setLeaving] = useState<(() => void) | null>(null);
	// "Share link": the file or folder a link is being made for.
	const [sharing, setSharing] = useState<{
		path: string;
		name: string;
		isFolder: boolean;
	}>();
	// the dock icon may go to the places: the browser (the same place) or this page (another) asks first
	useWindowCloseGuard(
		dirty ? DIRTY_MESSAGE : uploading ? UPLOAD_MESSAGE : null,
		"asks",
	);
	useEffect(() => {
		busy.current = dirty || uploading;
	}, [busy, dirty, uploading]);

	// What the browser last said it shows. The address is rebuilt from all of it, so a folder change and the editor closing
	// that goes with it (two calls) never leave the old file in it.
	const shown = useRef<FilesView>({
		instance,
		path,
		file,
		split,
		target,
		session,
		server,
	});
	const [folder, setFolder] = useState(path);
	const replace = useCallback(() => {
		const href = filesAddress(shown.current);
		if (router.state.location.href !== href) router.history.replace(href);
	}, [router]);
	const onPathChange = useCallback(
		(next: string) => {
			const keep = shown.current.file;
			shown.current = {
				...shown.current,
				path: next,
				// the open file stays only while its folder is the one shown
				file: keep !== undefined && parentOf(keep) === next ? keep : undefined,
			};
			setFolder(next);
			replace();
		},
		[replace],
	);
	const onFileChange = useCallback(
		(next: string | null) => {
			shown.current = { ...shown.current, file: next ?? undefined };
			replace();
		},
		[replace],
	);
	// The address is the truth for the open file when something else moves it (the navigation bar's back, a link): the browser
	// follows it, and what it reports next starts from there.
	useEffect(() => {
		shown.current = { ...shown.current, file };
	}, [file]);
	useEffect(() => {
		shown.current = { ...shown.current, split };
	}, [split]);
	// The second pane's folder changes the address's `split`, not its `path`.
	const onSplitPathChange = useCallback(
		(next: string) => {
			shown.current = { ...shown.current, split: next };
			replace();
		},
		[replace],
	);
	// A split that went away (turned off, or an address without it) takes the second pane's state with it.
	useEffect(() => {
		if (splitOn) return;
		setActive("a");
		setFileB(null);
		setDirtyIn((was) => (was.b ? { ...was, b: false } : was));
		setUploadingIn((was) => (was.b ? { ...was, b: false } : was));
	}, [splitOn]);

	/** Turns the split off, keeping the pane that is active: when that is the second, its folder becomes the window's folder. */
	const stopSplit = (freshFirst = false) => {
		const keepSecond = active === "b";
		shown.current = {
			...shown.current,
			split: undefined,
			...(keepSecond ? { path: shown.current.split, file: undefined } : {}),
		};
		setClosingSplit(null);
		setActive("a");
		if (freshFirst) {
			// the first pane's text was given up: it starts again at the new folder instead of asking a second time
			setFirstKey((key) => key + 1);
			setDirtyIn((was) => ({ ...was, a: false }));
		}
		replace();
	};
	const toggleSplit = () => {
		if (host?.kind !== "window") return;
		if (!splitOn) {
			// the second pane starts where the first is
			const start = shown.current.path ?? folder;
			if (start === undefined) return;
			shown.current = { ...shown.current, split: start };
			replace();
			return;
		}
		if (uploadingIn.b) {
			toast("The second pane is still uploading. Wait until it is done.", {
				kind: "info",
			});
			return;
		}
		// The first pane is the one that goes to the second pane's folder when that is the active one: its text goes too.
		const freshFirst = active === "b" && dirtyIn.a;
		if (freshFirst && uploadingIn.a) {
			// starting it afresh would end its uploads and their questions
			toast(
				"The first pane is still uploading. Wait for it to finish, then close the split.",
				{ kind: "info" },
			);
			return;
		}
		if (dirtyIn.b || freshFirst)
			setClosingSplit({
				name: [
					dirtyIn.b ? fileB : undefined,
					freshFirst ? shown.current.file : undefined,
				]
					.filter((file): file is string => file != null)
					.map(baseName)
					.join(" and "),
				freshFirst,
			});
		else stopSplit();
	};
	// Ctrl+\ (Cmd+\ on a Mac) while the focus is anywhere in this window (its sidebar included, which is a portal of the
	// browser). A layout that types the backslash with Alt (Option, AltGr) or Shift still says "\" in `key`; one that types
	// something else on that key is known by its place (`code`), as long as no Alt or Shift is held.
	const onShortcut = (event: KeyboardEvent) => {
		if (host?.kind !== "window") return;
		const mac = detectPlatform() === "mac";
		const backslash =
			event.key === "\\" ||
			(event.code === "Backslash" && !event.altKey && !event.shiftKey);
		if (
			backslash &&
			(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
		) {
			event.preventDefault();
			toggleSplit();
		}
	};

	// A frame that has not measured itself yet follows the viewport; do not flash the wrong screen meanwhile.
	const settled = host === null || host.measured !== false;
	// A machine is opened into its home folder, also where the places are a screen of their own (as drawn): they are
	// shown where the person comes back to the bare address from a folder.
	const [arrived, setArrived] = useState(
		path !== undefined || file !== undefined,
	);
	if (!arrived && (path !== undefined || file !== undefined)) setArrived(true);
	const places =
		host !== null &&
		!wide &&
		path === undefined &&
		file === undefined &&
		(target === undefined || arrived);
	// The browser keeps its state (an upload in flight, a folder, the tree) while the places list is shown again.
	const [started, setStarted] = useState(!places);
	if (!places && !started) setStarted(true);
	// On the phone the title of the screen is where the person is: the folder or the file, not "Files" over and over (P-100).
	const here = shown.current.file ?? folder ?? path;
	// The address of a server's files holds its id, not its name, and a machine can be renamed under an open window: the
	// view of the place names the window.
	const [placeName, setPlaceName] = useState<string>();
	useScreen(
		host?.kind === "phone"
			? {
					title:
						places || here === undefined
							? (placeName ?? "Files")
							: baseName(here) || "/",
				}
			: placeName
				? { title: filesTitle({ path: here, target: placeName }) }
				: null,
	);
	const leave = (go: () => void) => {
		busy.current = false;
		go();
	};
	// Another place starts the browser afresh, which would end an upload, so it waits for that; then it asks about unsaved
	// text.
	const ask = (go: () => void) => {
		if (uploading)
			toast("An upload is still running. Wait until it is done.", {
				kind: "info",
			});
		else if (dirty) setLeaving(() => go);
		else leave(go);
	};
	const switchTo = (href: string) => ask(() => router.history.replace(href));
	const where = useContext(MachinesPlaceContext);
	const startOver = (name: string) => ask(() => where?.again(name));
	// Held back above: the address goes back to what is on screen, then the same question as for any other way.
	const wantedHref = wanted && filesAddress(wanted);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each address asked for, with what is on screen then
	useEffect(() => {
		if (wantedHref === undefined) return;
		// The props are the address of what is on screen (`shown` keeps the folder behind the places list). Not `replace()`:
		// the router's state may still hold the address from before, and would call this no change.
		router.history.replace(
			filesAddress({ instance, path, file, split, target, session, server }),
		);
		switchTo(wantedHref);
	}, [wantedHref]);
	if (!settled) return null;

	// A wide window has a sidebar column that holds the places and the tree: the browser puts them there. In the phone, the
	// classic layout and a narrow window they stay inside the browser (or on the places screen).
	const sidebarSlot = host?.kind === "window" && wide ? slot : undefined;
	// With two panes only the active one draws into the column (null: draws nothing); the other keeps its folder and its state.
	const sidebarFor = (pane: "a" | "b") =>
		splitOn && sidebarSlot !== undefined && active !== pane
			? null
			: sidebarSlot;
	const onShareLink = (sharePath: string, entry: FileEntry) =>
		setSharing({
			path: sharePath,
			name: entry.name,
			isFolder: entry.type === "dir",
		});
	const mac = detectPlatform() === "mac";
	// A press or focus inside a pane makes it the active one, except on the Split toggle: it sits in the first pane's toolbar,
	// and turning the split off keeps the pane that was active.
	const activate = (pane: "a" | "b") => (event: SyntheticEvent) => {
		if (!(event.target as Element).closest(".fb-split-toggle")) setActive(pane);
	};
	// In the first pane's toolbar, where it stays whichever pane is active.
	const splitButton =
		host?.kind === "window" ? (
			<Tip text={`Two folders side by side (${mac ? "Cmd" : "Ctrl"}+\\)`}>
				<Button
					className="fb-split-toggle"
					size="sm"
					variant={splitOn ? "primary" : undefined}
					icon="panel-left"
					aria-pressed={splitOn}
					disabled={!splitOn && (shown.current.path ?? folder) === undefined}
					onClick={toggleSplit}
				>
					Split
				</Button>
			</Tip>
		) : null;
	// The host's files, opened from a terminal session this device controls: the toolbar offers the cd (a machine's or a server's
	// files have it in the banner).
	const onOpenInTerminal =
		target === undefined &&
		server === undefined &&
		session !== undefined &&
		terminalCd
			? (folder: string) => {
					terminalCd(folder);
					go(`/terminal/${session}`);
				}
			: undefined;
	const back = (to?: string) => switchTo(filesAddress({ instance, path: to }));
	const openServer = (id: string) =>
		switchTo(filesAddress({ instance, server: id }));
	const openOwnPlace =
		target === undefined && server === undefined ? undefined : back;
	// The files with unsaved text, the first pane's first.
	const unsaved = () =>
		[dirtyIn.a ? shown.current.file : undefined, dirtyIn.b ? fileB : undefined]
			.filter((name): name is string => name != null)
			.map(baseName)
			.join(" and ");
	const placeHref = (to: string) =>
		filesAddress({
			instance,
			target,
			server,
			session,
			path: to,
			split: shown.current.split,
		});
	/** "Back to your files" from a machine: its row gets the focus where the list of places is next drawn. */
	const backFromMachine = (id?: string) => {
		if (id !== undefined && !dirty && !uploading)
			focusRowNext(win?.id ?? "", id);
		back();
	};
	const screens = (
		saved?: Extract<ServerPlace, { status: "ready" }>,
		machine?: MachineReady,
	) => {
		const banner = saved ? (
			<RemoteBanner
				target={saved.server.name}
				address={saved.server.address}
				user={saved.server.user}
				server={saved.server}
				viewOnly={saved.files.readOnly === true}
				problem={
					saved.problem ??
					(saved.viewOnly
						? { line: saved.viewOnly, text: saved.viewOnly }
						: undefined)
				}
				session={saved.files.sessionId}
				path={folder ?? path ?? "/"}
				onBack={() => back()}
			/>
		) : machine ? (
			<MachineBanner
				place={machine}
				path={folder ?? path ?? "/"}
				onBack={() => backFromMachine(machine.files.machineId)}
			/>
		) : null;
		const viewOnly = (saved?.viewOnly ?? machine?.viewOnly) !== undefined;
		const drawn = (
			<>
				{places ? (
					<>
						{banner}
						<PlacesScreen
							hrefOf={placeHref}
							onOpen={(to) => router.history.replace(placeHref(to))}
							onServer={openServer}
						/>
					</>
				) : null}
				{started ? (
					// biome-ignore lint/a11y/noStaticElementInteractions: only listens for the window's split shortcut, which bubbles up from the controls inside
					<div className="fb-slot" hidden={places} onKeyDown={onShortcut}>
						{banner}
						<div
							className={clsx(
								"fb-split",
								splitOn && "is-on",
								splitOn && !wide && "is-stacked",
							)}
						>
							{/* A pane is the active one when the last pointer press or focus was inside it. */}
							<div
								className={clsx(
									"fb-split-pane",
									splitOn && active === "a" && "is-active",
								)}
								onPointerDownCapture={activate("a")}
								onFocusCapture={activate("a")}
							>
								<FilesBrowser
									paneLabel={splitOn ? "Left pane" : undefined}
									keys={!splitOn || active === "a"}
									traySlot={splitOn ? traySlot : undefined}
									key={firstKey}
									className="fb-win"
									initialPath={
										path ?? (file === undefined ? undefined : parentOf(file))
									}
									followInitialPath
									file={file}
									onFileChange={onFileChange}
									onPathChange={onPathChange}
									onDirtyChange={setDirtyA}
									onUploadingChange={setUploadingA}
									sidebarSlot={sidebarFor("a")}
									onOwnPlace={openOwnPlace}
									onServer={openServer}
									readOnly={viewOnly}
									onOpenInTerminal={onOpenInTerminal}
									onShareLink={onShareLink}
									barExtra={splitButton}
								/>
							</div>
							{splitOn ? (
								<div
									className={clsx(
										"fb-split-pane",
										active === "b" && "is-active",
									)}
									onPointerDownCapture={activate("b")}
									onFocusCapture={activate("b")}
								>
									<FilesBrowser
										className="fb-win"
										paneLabel="Right pane"
										keys={active === "b"}
										traySlot={traySlot}
										initialPath={split}
										followInitialPath
										onFileChange={setFileB}
										onPathChange={onSplitPathChange}
										onDirtyChange={setDirtyB}
										onUploadingChange={setUploadingB}
										sidebarSlot={sidebarFor("b")}
										onOwnPlace={openOwnPlace}
										onServer={openServer}
										readOnly={viewOnly}
										onOpenInTerminal={onOpenInTerminal}
										onShareLink={onShareLink}
									/>
								</div>
							) : null}
						</div>
						{splitOn ? (
							<div className="fb-tray-slot" ref={setTraySlot} />
						) : null}
					</div>
				) : null}
				{sharing ? (
					<ShareLinkDialog
						path={sharing.path}
						name={sharing.name}
						isFolder={sharing.isFolder}
						server={server}
						machine={machine?.files.machineId}
						onClose={() => setSharing(undefined)}
					/>
				) : null}
				{closingSplit ? (
					<DiscardDialog
						name={closingSplit.name}
						onKeep={() => setClosingSplit(null)}
						onDiscard={() => stopSplit(closingSplit.freshFirst)}
					/>
				) : null}
				{leaving ? (
					<DiscardDialog
						name={unsaved()}
						onKeep={() => setLeaving(null)}
						onDiscard={() => {
							setLeaving(null);
							leave(leaving);
						}}
					/>
				) : null}
			</>
		);
		// in a machine, starting over asks first, like every other way out of this browser
		return machine && where ? (
			<MachinesPlaceContext.Provider value={{ ...where, again: startOver }}>
				{drawn}
			</MachinesPlaceContext.Provider>
		) : (
			drawn
		);
	};
	if (server !== undefined)
		return (
			<ServerFilesView
				id={server}
				session={session}
				sidebarSlot={sidebarSlot}
				onOwnPlace={back}
				onServer={openServer}
			>
				{(saved) => (
					<>
						<PlaceTitle name={saved.server.name} onName={setPlaceName} />
						{screens(saved)}
					</>
				)}
			</ServerFilesView>
		);
	if (target === undefined) return screens();
	return (
		<MachineFilesView
			name={target}
			session={session}
			sidebarSlot={sidebarSlot}
			onOwnPlace={back}
			onServer={openServer}
			onBack={backFromMachine}
		>
			{(machine) => (
				<>
					<PlaceTitle name={machine.files.machine} onName={setPlaceName} />
					{screens(undefined, machine)}
				</>
			)}
		</MachineFilesView>
	);
}

import {
	type ClipboardEntry,
	isServerTarget,
	TERMINAL_GONE,
	type TerminalRole,
	type TerminalSession,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import clsx from "clsx";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { DONE, isMac, NavLink, useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { type ToastOptions, useToast } from "@/components/ui/toast";
import { accessMineKey } from "@/features/access/keys";
import { useAccess } from "@/features/access/useAccess";
import { ClaudeChatView } from "@/features/claude-view/ClaudeChatView";
import { useClaudeProbe } from "@/features/claude-view/useClaudeView";
import {
	readViewChoice,
	type ViewChoice,
	writeViewChoice,
} from "@/features/claude-view/view-choice";
import { DiscardDialog } from "@/features/files/dialogs";
import { filesAddress, filesRemoteHref } from "@/features/files/href";
import { hasControlChars, shellQuote } from "@/features/files/paths";
import { registerTerminalCd } from "@/features/files/terminal-bridge";
import { useAppHost, useImmersive } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { neoCode, shouldRetry } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { TOUCH_QUERY, useIsDesktop } from "@/lib/hooks";
import { useTheme } from "@/lib/theme";
import { trpcClient } from "@/lib/trpc";
import { useWindow } from "@/lib/window";
import { SessionAnswerTag } from "./AnswerTag";
import { ClipboardPanel } from "./ClipboardPanel";
import { type CloseChoice, CloseTerminalDialog } from "./CloseTerminalDialog";
import { copyText } from "./clipboard";
import {
	forgetSession,
	isSilent,
	killFailure,
	notReached,
	takeEndedHere,
	takeForgottenHere,
	useCloseCalls,
	whereOf,
} from "./close-ask";
import { currentDevice } from "./device";
import { FromNoteBar, type FromNoteState, useFromNote } from "./FromNoteBar";
import { filesAccess } from "./files-access";
import { checkGate, type SocketGateControl } from "./gate";
import { HistoryViewer } from "./HistoryViewer";
import { targetsKey } from "./NewSessionDialog";
import { NewTabButton } from "./NewTabButton";
import { shellAnswers } from "./new-session";
import { Banner, Card } from "./OverlayCard";
import {
	PhoneHeader,
	PhoneStatus,
	useReconnectOnWake,
	useSwipeToHistory,
} from "./PhoneChrome";
import { NO_MODIFIERS, PhoneKeyBar, withModifiers } from "./PhoneKeyBar";
import {
	labelOf,
	PasteError,
	pastePaths,
	pasteProblem,
	uploadPasteFile,
} from "./paste-files";
import { withPaths } from "./paste-note";
import { useSessionList, useTerminalSettings } from "./queries";
import { useRenderer } from "./renderer";
import { StatusBar } from "./StatusBar";
import { serversKey, useServers, useTargetColours } from "./servers/queries";
import {
	KeptNote,
	knowsWhy,
	ServerCard,
	ServerEnded,
	type ServerOfSession,
	serverCardFor,
} from "./servers/ServerOverlay";
import { lostTmux, ownState, serverState } from "./servers/server-state";
import { useSessionActions } from "./session-actions";
import { useSessionContext, useSessionTitles } from "./session-info";
import { startHereHref } from "./session-links";
import { TabStrip } from "./TabStrip";
import { Toolbar } from "./Toolbar";
import { useTabMoves } from "./tab-moves";
import { useBackFromEnded } from "./useBackFromEnded";
import { useNewSession } from "./useNewSession";
import { type TerminalSocket, useTerminalSocket } from "./useTerminalSocket";
import { useOpenTabs, useTerminalWindow } from "./useTerminalWindow";
import {
	useSeenController,
	useSessionNow,
	useWindowClose,
} from "./window-close";
import { ownerOf, readTerminalWindows } from "./windows";
import {
	createXterm,
	resolveScheme,
	type XtermHandle,
	type XtermOptions,
} from "./xterm";
import "./terminal.css";
import "./phone.css";

const FALLBACK_SIZE = { cols: 80, rows: 24 };

function AllSessions() {
	const win = useTerminalWindow();
	return (
		<NavLink href={win.href("/terminal/sessions")} className="btn btn-sm">
			<Icon name="list" size="sm" />
			<span>All sessions</span>
		</NavLink>
	);
}

/** Seconds until `at`, counting down. */
function useSecondsUntil(at: number | null) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (at === null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [at]);
	return at === null ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

function Retrying({
	socket,
	where,
}: {
	socket: TerminalSocket;
	/** What the session runs on. */
	where: string;
}) {
	const seconds = useSecondsUntil(socket.retryAt);
	return (
		<Banner
			icon="loader"
			tone="warn"
			title="Reconnecting…"
			actions={
				<Button size="sm" onClick={socket.retry}>
					Try again now
				</Button>
			}
		>
			The session is still running on {where}.{" "}
			{socket.retryAt === null
				? "Reconnecting…"
				: `Retrying in ${seconds} s${socket.attempt > 1 ? ` (attempt ${socket.attempt})` : ""}`}
		</Banner>
	);
}

/** How long a broken line may take to come back before the card says so. */
export const LOST_CARD_MS = 3000;

/** True once `on` has held for `ms`. */
function useLasting(on: boolean, ms: number) {
	const [held, setHeld] = useState(false);
	useEffect(() => {
		if (!on) return;
		const timer = setTimeout(() => setHeld(true), ms);
		return () => {
			clearTimeout(timer);
			setHeld(false);
		};
	}, [on, ms]);
	return on && held;
}

/** The connection states in which "the computer does not answer" is the thing to say; the others have their own words. */
const AWAY_STATES: readonly TerminalSocket["state"][] = [
	"live",
	"connecting",
	"reconnecting",
	"unreachable",
];

/** The session's computer does not answer: what the card over the terminal needs. */
type Away = {
	/** The computer's name. */
	where: string;
	/**
	 * A line at the top instead of the card: "Wait for it" was chosen, or the terminal was connected when the silence began,
	 * has not broken since and may be typed in (one listing that failed says nothing about it).
	 */
	small: boolean;
	wait(): void;
};

/** What sits over the terminal: a card when it cannot be used, banners when it can. */
function Overlay({
	socket,
	name,
	session,
	sessionId,
	controllerLabel,
	startHere,
	server,
	serverRemoved,
	unlisted,
	away,
	cameBack,
	closeSession,
	closing,
	closeTab,
}: {
	socket: TerminalSocket;
	/** What the session is called on screen. */
	name: string;
	session: TerminalSession | undefined;
	sessionId: string;
	controllerLabel: string | undefined;
	/** `/terminal/new` on the machine and in the directory of this session, when they are known. */
	startHere: string | undefined;
	/** The saved server the session is on, if it is on one. */
	server: ServerOfSession | undefined;
	/** The session was on a saved server that neod does not have any more. */
	serverRemoved: boolean;
	/** The name of the server whose tmux session neod stopped listing; the session may run on there. */
	unlisted: string | undefined;
	away: Away | undefined;
	/** The computer's name, when it answered again and the session had ended meanwhile. */
	cameBack: string | undefined;
	/** Takes a running session off neod's list, without waiting for its computer; undefined: it does not run. */
	closeSession: (() => void) | undefined;
	closing: boolean;
	closeTab: () => void;
}) {
	const win = useTerminalWindow();
	let content: ReactNode = null;
	let card = true;
	const close = closeSession ? (
		<Button
			size="sm"
			loading={closing}
			disabled={closing}
			onClick={closeSession}
		>
			Close session
		</Button>
	) : null;
	if (cameBack !== undefined)
		return (
			<div className="trm-ov has-card">
				<Card
					icon="terminal"
					tone="warn"
					title={`${cameBack} is back, but this session ended meanwhile`}
					actions={
						<>
							<Button size="sm" onClick={closeTab}>
								Close
							</Button>
							{startHere ? (
								<NavLink href={startHere} className="btn btn-sm btn-primary">
									<Icon name="plus" size="sm" />
									<span>New session here</span>
								</NavLink>
							) : null}
						</>
					}
				>
					Nothing of it runs there any more.
				</Card>
			</div>
		);
	if (away && !away.small)
		return (
			<div className="trm-ov has-card">
				<Card
					icon="alert-circle"
					tone="warn"
					title={`${away.where} does not answer`}
					actions={
						<>
							{close}
							<Button size="sm" variant="primary" onClick={away.wait}>
								Wait for it
							</Button>
						</>
					}
				>
					It may be asleep or switched off. The session continues if it comes
					back.
				</Card>
			</div>
		);
	// a server that cannot be used says why itself, in place of the connection's own words
	if (!away && server && serverCardFor(server, socket.state))
		return (
			<div className="trm-ov has-card">
				<ServerCard server={server} onRetry={socket.retry} close={close} />
			</div>
		);
	// waiting for a silent computer: the line, and of the banners only those of a terminal that is attached
	switch (away ? "live" : socket.state) {
		case "connecting":
			content = (
				<div className="trm-scrim is-soft">
					<div className="trm-conning" role="status">
						<Icon name="loader" size="lg" />
						<b>Attaching to “{name}”</b>
						<span>
							{socket.waiting
								? `neod is waiting for another sign-in to ${server?.name ?? "this server"}.`
								: server?.kept
									? `A shell on ${server.name}, kept in neod`
									: `tmux attach -t neo-${sessionId}`}
						</span>
					</div>
				</div>
			);
			break;
		case "expired":
			content = (
				<Card icon="log-out" tone="info" title="Signed out">
					Your sign-in ended. Taking you to the login page.
				</Card>
			);
			break;
		case "detached":
			content = (
				<Card
					icon="log-out"
					tone="info"
					title="Detached"
					actions={
						<>
							<AllSessions />
							<Button variant="primary" onClick={socket.retry}>
								Reattach
							</Button>
						</>
					}
				>
					This device was detached from “{name}”. The session keeps running.
				</Card>
			);
			break;
		case "replaced":
			content = (
				<Card
					icon="monitor"
					tone="warn"
					title="Open in another tab"
					actions={
						<Button variant="primary" onClick={socket.retry}>
							Use here
						</Button>
					}
				>
					This session is open in another tab of this browser. Use it here and
					that tab stops.
				</Card>
			);
			break;
		case "unreachable":
			content = (
				<Card
					icon="alert-circle"
					tone="bad"
					title="Cannot connect"
					actions={
						<>
							<AllSessions />
							{close}
							<Button variant="primary" onClick={socket.retry}>
								Try again
							</Button>
						</>
					}
				>
					{socket.reason ??
						"The terminal could not be reached. Check that the server is running and that you opened neod at its usual address."}
				</Card>
			);
			break;
		case "forbidden":
			content = (
				<Card
					icon="alert-circle"
					tone="bad"
					title="Terminal not allowed"
					actions={
						<>
							<AllSessions />
							{socket.heldForServer ? close : null}
						</>
					}
				>
					{socket.reason ?? "The server refused this connection."}
				</Card>
			);
			break;
		case "missing":
			content = (
				<Card
					icon="terminal"
					tone="bad"
					// "ended" only where neod knows that the owner ended it: one taken off the list may still run
					title={
						socket.gone === TERMINAL_GONE.killed
							? "This session has ended"
							: "This session is no longer in the list"
					}
					actions={
						<>
							<AllSessions />
							<NavLink
								href={win.href("/terminal/new")}
								className="btn btn-sm btn-primary"
							>
								<Icon name="plus" size="sm" />
								<span>New session</span>
							</NavLink>
						</>
					}
				>
					{socket.gone === TERMINAL_GONE.killed
						? "neod keeps nothing of a session that was ended. There is nothing to remove."
						: "A session leaves the list when you end or forget it, and a day after it ends by itself."}
				</Card>
			);
			break;
		default: {
			card = false;
			const banners: ReactNode[] = [];
			if (away) {
				banners.push(
					<Banner
						key="away"
						icon="alert-circle"
						tone="warn"
						title={`Waiting for ${away.where}…`}
						actions={close}
					>
						{null}
					</Banner>,
				);
			}
			if (!away && socket.state === "reconnecting") {
				banners.push(
					<Retrying
						key="retry"
						socket={socket}
						where={server?.name ?? "the host"}
					/>,
				);
			}
			if (socket.state === "ended" && server?.kept) {
				banners.push(
					<ServerEnded
						key="ended"
						server={server}
						name={name}
						// what the next one is called: the name itself, not the title with its number or machine
						again={{
							name: session?.name ?? server.name,
							named: session ? session.named : false,
						}}
						restarted={socket.restarted}
						exitCode={socket.exitCode}
						actions={<AllSessions />}
					/>,
				);
			} else if (socket.state === "ended") {
				banners.push(
					<Banner
						key="ended"
						icon="alert-circle"
						tone="bad"
						title={
							typeof socket.exitCode === "number"
								? `Process exited (code ${socket.exitCode})`
								: "Session ended"
						}
						actions={
							<>
								<AllSessions />
								{startHere && !serverRemoved ? (
									<NavLink href={startHere} className="btn btn-sm btn-primary">
										<Icon name="plus" size="sm" />
										<span>Start a new session here</span>
									</NavLink>
								) : null}
							</>
						}
					>
						{unlisted !== undefined
							? `neod no longer lists “${name}”. It may still run in tmux on ${unlisted}.`
							: serverRemoved
								? `“${name}” ended: its server is no longer saved in neod.`
								: server
									? `“${name}” ended: neod no longer finds its tmux session on ${server.name}.`
									: `“${name}” ended: its tmux session is gone (it was killed, or the machine or tmux restarted). Nothing runs here any more.`}
					</Banner>,
				);
			}
			if (socket.state === "live" && socket.moved) {
				banners.push(
					<Banner
						key="moved"
						icon="log-out"
						tone="warn"
						title={`Session moved to ${socket.moved.label}`}
						actions={
							<Button
								size="sm"
								variant="primary"
								icon="arrow-down"
								onClick={socket.takeover}
							>
								Take back
							</Button>
						}
					>
						Control was taken over from there. The session is still running.
					</Banner>,
				);
			} else if (socket.state === "live" && socket.role === "mirror") {
				banners.push(
					<Banner
						key="mirror"
						icon="eye"
						tone="info"
						title={`Mirroring${controllerLabel ? ` ${controllerLabel}` : ""}`}
						actions={
							<Button
								size="sm"
								variant="primary"
								icon="arrow-down"
								onClick={socket.takeover}
							>
								Take over
							</Button>
						}
					>
						Read-only. You see their output live.
					</Banner>,
				);
			}
			content = banners;
		}
	}
	return <div className={clsx("trm-ov", card && "has-card")}>{content}</div>;
}

const picturesOf = (n: number) => `${n} ${n === 1 ? "picture" : "pictures"}`;

/**
 * One session: tab strip, toolbar, the terminal, status bar. The socket and the xterm instance live as long as this
 * component; the page keys it by session id.
 */
export function Workspace({
	sessionId,
	mode = "controller",
	takeover = false,
	history = false,
	view,
}: {
	sessionId: string;
	/** How to attach: take the session or only watch it. */
	mode?: TerminalRole;
	/** "Take over" from the sessions manager: take the session once the socket is live as a mirror. */
	takeover?: boolean;
	/** `?history=true`: the read-only history viewer is open over the terminal. */
	history?: boolean;
	/** `?view=chat`: open the chat view (a push about a dialog of Claude Code links here). */
	view?: "chat";
}) {
	const go = useGo();
	// In a desktop window: one session per window, no tab strip, and "Detach" closes the window.
	const win = useWindow();
	// On the phone a session is a full-screen app screen: the dock and the navigation bar go away, the header has the way up.
	const host = useAppHost();
	const onPhone = host?.kind === "phone";
	useImmersive(onPhone);
	const { theme } = useTheme();
	const isDesktop = useIsDesktop();
	const device = useMemo(() => currentDevice(), []);
	const sessions = useSessionList();
	const { settings, update } = useTerminalSettings();
	const [renderer, setRenderer] = useRenderer();
	const tw = useTerminalWindow();
	const starter = useNewSession();
	const { tabs, close, reorder } = useOpenTabs(sessionId, sessions.data);
	const moves = useTabMoves(sessions.data);
	const hostRef = useRef<HTMLDivElement>(null);
	const termRef = useRef<XtermHandle | null>(null);
	const socketRef = useRef<TerminalSocket | null>(null);
	const [size, setSize] = useState(FALLBACK_SIZE);
	// A line from a note, offered below the terminal (FromNoteBar).
	const fromNoteRef = useRef<FromNoteState | null>(null);
	// Sticky Ctrl/Alt of the phone key bar; the next typed character takes them too.
	const [mods, setMods] = useState(NO_MODIFIERS);
	const modsRef = useRef(mods);
	modsRef.current = mods;
	// Files pasted or dropped on the terminal; the handler below is current on every render.
	const onFilesRef = useRef<(files: File[]) => void>(() => {});
	const onPlainPicturesRef = useRef<() => void>(() => {});
	const onPicturesRef = useRef<NonNullable<XtermOptions["onPictures"]>>(
		() => {},
	);

	// Declared before the socket's effect: the terminal exists when the socket asks for its size.
	const initial = useRef({ settings, theme, renderer });
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const {
			settings: first,
			theme: firstTheme,
			renderer: firstRenderer,
		} = initial.current;
		const term = createXterm(host, {
			fontSize: first.fontSize,
			scrollback: first.scrollbackLines,
			scheme: resolveScheme(first.scheme, firstTheme),
			renderer: firstRenderer,
			onInput: (bytes) => {
				fromNoteRef.current?.typed(bytes);
				const armed = modsRef.current;
				// One typed character takes the armed modifiers and clears them; paste and escape sequences do not.
				if ((armed.ctrl || armed.alt) && bytes.length === 1) {
					modsRef.current = NO_MODIFIERS;
					setMods(NO_MODIFIERS);
					socketRef.current?.send(
						withModifiers(String.fromCharCode(bytes[0] ?? 0), armed),
					);
					return;
				}
				socketRef.current?.send(bytes);
			},
			onResize: (next) => {
				setSize(next);
				socketRef.current?.resize(next.cols, next.rows);
			},
			onFiles: (files) => onFilesRef.current(files),
			onPictures: (note, text) => onPicturesRef.current(note, text),
			onPlainPictures: () => onPlainPicturesRef.current(),
		});
		termRef.current = term;
		setSize(term.size());
		return () => {
			term.dispose();
			termRef.current = null;
		};
	}, []);

	// A program in the session copied something. The controller's browser puts it on the clipboard by itself; where the
	// browser refuses (no focus, no permission, Safari wants a tap) or this device only watches, a toast offers the copy.
	const toast = useToast();
	const [clipboardOpen, setClipboardOpen] = useState(false);
	const onCopied = useRef<
		(entry: ClipboardEntry, info: { controller: boolean }) => void
	>(() => {});
	onCopied.current = (entry, { controller }) => {
		const offer = (sub: string) =>
			toast("Copied in the terminal", {
				kind: "info",
				sub,
				duration: 12_000,
				action: {
					label: "Copy",
					onClick: () => {
						copyText(entry.text).catch(() =>
							toast("The browser did not allow copying", { kind: "error" }),
						);
					},
				},
			});
		if (!controller) {
			offer("This device only watches. Copy it here?");
			return;
		}
		copyText(entry.text).then(
			() =>
				toast("Copied to your clipboard", {
					kind: "success",
					sub: `${formatBytes(entry.bytes)} from the terminal`,
					duration: 2500,
				}),
			() => offer("Your browser did not allow copying by itself."),
		);
	};

	const io = useMemo(
		() => ({
			onData: (bytes: Uint8Array) => {
				termRef.current?.write(bytes);
			},
			onReset: () => termRef.current?.reset(),
			getSize: () => termRef.current?.size() ?? FALLBACK_SIZE,
			onClipboard: (entry: ClipboardEntry, info: { controller: boolean }) =>
				onCopied.current(entry, info),
		}),
		[],
	);
	// The network policy: a session whose app is hidden or view only from here is not attached to. Neither is a session on a
	// saved server that neod starts nothing for until the owner acts.
	const access = useAccess();
	const queryClient = useQueryClient();
	const target = sessions.data?.find((s) => s.id === sessionId)?.target;
	const onServer = target !== undefined && isServerTarget(target);
	const servers = useServers(onServer);
	// until the list says what the session runs on, it may be a server
	const gated = !!access || onServer || sessions.isPending;
	const gateNow = gated ? checkGate(queryClient, sessionId) : null;
	// One plain try: the default retries and the pause while offline would hold a dropped terminal for seconds.
	const once = { staleTime: 0, retry: false, networkMode: "always" } as const;
	const gate: SocketGateControl | undefined = gated
		? {
				check: () => checkGate(queryClient, sessionId),
				refresh: () =>
					Promise.all([
						access
							? queryClient.fetchQuery({
									queryKey: accessMineKey,
									queryFn: () => trpcClient.access.mine.query(),
									...once,
								})
							: null,
						onServer
							? queryClient.fetchQuery({
									queryKey: serversKey,
									queryFn: () => trpcClient.sshServers.list.query(),
									...once,
								})
							: null,
					]).then(() => {}),
				key: gateNow
					? `${gateNow.state}:${"app" in gateNow ? gateNow.app : ""}`
					: "open",
			}
		: undefined;
	const socket = useTerminalSocket(sessionId, mode, io, gate);
	socketRef.current = socket;
	useReconnectOnWake(socket, !isDesktop);
	// a server that was removed or changed ends sessions: what the screen says then needs the list as it is now
	useEffect(() => {
		if (socket.state === "ended" && onServer)
			void queryClient.invalidateQueries({ queryKey: serversKey });
	}, [socket.state, onServer, queryClient]);

	const router = useRouter();
	const tookOver = useRef(false);
	useEffect(() => {
		if (!takeover || tookOver.current) return;
		if (socket.state !== "live") return;
		tookOver.current = true;
		if (socket.role === "mirror") socket.takeover();
		// One-shot: drop it from the address (same page, so the window keeps its key) or a saved desktop layout, a
		// reload or "Reload window" would take the session away from the other device again.
		const url = new URL(router.state.location.href, "http://neo.invalid");
		url.searchParams.delete("takeover");
		router.history.replace(`${url.pathname}${url.search}${url.hash}`);
	}, [takeover, socket.state, socket.role, socket.takeover, router]);

	useEffect(
		() => termRef.current?.setFont(settings.fontSize),
		[settings.fontSize],
	);
	useEffect(
		() => termRef.current?.setScheme(resolveScheme(settings.scheme, theme)),
		[settings.scheme, theme],
	);
	useEffect(() => termRef.current?.setRenderer(renderer), [renderer]);
	const interactive = socket.state === "live" && socket.role === "controller";
	const interactiveRef = useRef(interactive);
	interactiveRef.current = interactive;
	// why this device may not type, when it may not: no connection, or another device in control
	const lostRef = useRef(false);
	lostRef.current = ["connecting", "reconnecting", "unreachable"].includes(
		socket.state,
	);
	useEffect(() => termRef.current?.setReadOnly(!interactive), [interactive]);
	const fromNote = useFromNote(sessionId, {
		interactive,
		mirror: socket.state === "live" && socket.role === "mirror",
		ended: socket.state === "ended",
		paste: (line) => {
			// An armed Ctrl or Alt of the key bar must not take a character of it.
			modsRef.current = NO_MODIFIERS;
			setMods(NO_MODIFIERS);
			termRef.current?.paste(line);
		},
		focus: () => {
			if (!chatShownRef.current) termRef.current?.focus();
		},
	});
	fromNoteRef.current = fromNote;
	// The chat view hides the terminal (`visibility: hidden`); a hidden terminal is never focused by code.
	const chatShownRef = useRef(false);
	const windowFocusedRef = useRef(win?.focused);
	windowFocusedRef.current = win?.focused;
	useEffect(() => {
		// Focusing raises the window: one behind another stays there when its session comes up (several Terminal windows).
		if (!interactive || windowFocusedRef.current === false) return;
		// A tab being renamed keeps the keyboard, and so does the tab that got it after a close by keyboard: the connection
		// of the session may just have come up.
		const held = document.activeElement?.matches(
			".trm-tab-rename, [data-keeps-focus]",
		);
		if (!chatShownRef.current && !held) termRef.current?.focus();
	}, [interactive]);

	const listed = sessions.data?.find((s) => s.id === sessionId);
	// The screen stays after neod has dropped the row of a session that ended. What the list said last goes before the
	// socket's own copy, which is from the attach: it may have been renamed since, and it still says running.
	const seen = useRef<TerminalSession>(undefined);
	if (listed) seen.current = listed;
	const last =
		(seen.current?.id === sessionId ? seen.current : null) ?? socket.session;
	const over = useMemo(
		() => last && { ...last, state: "ended" as const },
		[last],
	);
	const session = listed ?? (socket.state === "ended" ? over : socket.session);
	// what it is called among this window's tabs; a session the list does not hold yet is titled by what the socket said
	const titleOf = useSessionTitles(
		sessions.data && !listed && socket.session
			? [...sessions.data, socket.session]
			: sessions.data,
		tabs.includes(sessionId) ? tabs : [...tabs, sessionId],
	);
	// the title the list gave it last: a title of its own would be made up anew once the row is gone
	const titled = useRef<{ id: string; full: string }>(undefined);
	if (listed) titled.current = { id: sessionId, full: titleOf(listed).full };
	const name =
		!listed && titled.current?.id === sessionId
			? titled.current.full
			: session
				? titleOf(session).full
				: sessionId;
	/** The row this screen's session no longer has: its tab is still drawn by it, under that name. */
	const past =
		!listed && socket.state === "ended" && over ? { ...over, name } : null;
	useBackFromEnded(sessionId, listed?.state, socket);

	// The list says `kept` only while the session runs; what was seen then still holds once it has ended. A running one that
	// is not kept is a tmux session, whatever the server's setting says by now.
	const keptSeen = useRef(false);
	const tmuxSeen = useRef(false);
	if (session?.kept || socket.session?.kept) keptSeen.current = true;
	else if (session?.state === "running" && isServerTarget(session.target))
		tmuxSeen.current = true;
	const serverView = servers.data?.find((s) => s.id === target);
	const serverName = useRef<string>(undefined);
	if (serverView) serverName.current = serverView.name;
	const server: ServerOfSession | undefined = serverView
		? {
				name: serverView.name,
				target: serverView.id,
				kept:
					keptSeen.current ||
					(!tmuxSeen.current &&
						(serverView.keep === "neod" || serverView.tmux === false)),
				noTmux: serverView.tmux === false,
				lost: lostTmux(serverView),
				state: serverState(serverView, servers.data ?? [], Date.now()),
			}
		: undefined;
	const serverRemoved =
		!server &&
		servers.data !== undefined &&
		!!session &&
		isServerTarget(session.target);
	// The server's tmux session that neod does not look for any more: it may well run on there.
	const unlisted =
		socket.state === "ended" &&
		tmuxSeen.current &&
		!keptSeen.current &&
		(serverRemoved || serverView?.keep === "neod")
			? (serverName.current ?? "the server")
			: undefined;
	const colourOf = useTargetColours(sessions.data);
	// the colour of the session on screen: the frame of its terminal, its status line and the phone's header
	const colour = session ? colourOf(session.target) : undefined;
	// The tag of how the target answers gives way to what is known for certain: what neod knows of a saved server's sign-in,
	// and that this tab waits for another one.
	const tagged =
		session && (socket.waiting || (server && ownState(server.state)))
			? { ...session, answering: undefined }
			: session;

	// The window is named by the session in front ("Terminal — build"), so several windows can be told apart.
	const setTitle = useRef(win?.setTitle);
	setTitle.current = win?.setTitle;
	const sessionName = session ? name : undefined;
	useEffect(() => {
		if (!sessionName) return;
		setTitle.current?.(sessionName);
		return () => setTitle.current?.("Terminal");
	}, [sessionName]);

	/** The tab to show when the one at `at` leaves `rest`: the nearest to its left whose session exists, else the first. */
	const neighbour = (rest: readonly string[], at: number) => {
		const exists = (id: string) =>
			!sessions.data || sessions.data.some((s) => s.id === id);
		return rest.slice(0, at).findLast(exists) ?? rest.find(exists);
	};

	// The session on screen is now a tab of another open window (moved there, or claimed by it): show the neighbour, so this
	// window lets go of the session and two sockets of this device never fight for it. The session runs on either way.
	const place = useRef(0);
	if (tabs.includes(sessionId)) place.current = tabs.indexOf(sessionId);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tabs` is the change that is waited for
	useEffect(() => {
		const lists = readTerminalWindows();
		const owner = ownerOf(lists, sessionId);
		if (!tw.others.some((other) => other.name === owner)) return;
		const next = neighbour(lists[tw.name] ?? [], place.current);
		go(tw.href(next ? `/terminal/${next}` : "/terminal/sessions"));
	}, [tabs, tw.others, sessionId]);

	// The Files button opens the Files app at the session's folder: the machine's files (the remote view) for a session on a
	// machine, the server's for a session on a saved server, the host's for a session on the host. Whether a machine can be
	// reached is asked of the server. The app keeps
	// its own guards for unsaved text and running uploads.
	const sessionTarget = session?.target ?? "host";
	const targets = useQuery({
		queryKey: targetsKey,
		queryFn: () => trpcClient.terminal.targets.list.query(),
		enabled: sessionTarget !== "host",
		staleTime: 15_000,
	});
	const filesAccessNow = filesAccess(sessionTarget, targets);
	const filesAvailable = filesAccessNow.available;

	// The computer does not answer, or the line to it broke and did not come back at once. neod keeps trying either way. A
	// shell that neod holds is not one that can come back: it ends with its line.
	const lostLong = useLasting(socket.lost && !socket.waiting, LOST_CARD_MS);
	const away =
		session?.state === "running" &&
		// this host is not a computer that can be asleep while neod on it answers
		sessionTarget !== "host" &&
		!session.kept &&
		!server?.kept &&
		!(server && knowsWhy(server)) &&
		AWAY_STATES.includes(socket.state) &&
		(tagged?.answering?.state === "silent" || lostLong);
	const targetNow = targets.data?.find((t) => t.id === sessionTarget);
	const where =
		server?.name ?? targetNow?.away ?? targetNow?.label ?? sessionTarget;
	const [waits, setWaits] = useState(false);
	useEffect(() => {
		if (!away) setWaits(false);
	}, [away]);
	// neod says `hello` once it has started ssh, which is no word from the computer: a reconnect during a silence does not
	// count as connected. Only what was attached before it began, and stayed so, keeps its terminal in sight.
	const attached = useRef(false);
	attached.current =
		socket.state === "live" && !socket.lost && (!away || attached.current);
	// What was away and turns out to have ended gets a card of its own; what answers again with its session does not.
	const wasAway = useRef(false);
	if (away) wasAway.current = true;
	else if (
		socket.state === "live" &&
		!socket.lost &&
		listed?.state === "running" &&
		listed.answering?.state !== "silent"
	)
		wasAway.current = false;
	const cameBack =
		wasAway.current &&
		listed?.state === "ended" &&
		!server?.kept &&
		!serverRemoved &&
		unlisted === undefined
			? where
			: undefined;

	// Chat or Terminal: offered only while Claude Code runs in the session. The choice is remembered per session on this device.
	// The terminal below stays mounted in Chat (hidden), so its socket and screen are never torn down by the toggle.
	// Only a session on the host, on a machine or on a saved server can run the chat view: a container shell has no tmux, and
	// asking would only make the server refuse it every 15 s. The kind comes from the targets list, so nothing is asked before
	// it is known. A saved server answers "none" while its "Claude Code" switch is off.
	const serverSession = isServerTarget(sessionTarget);
	const chatTarget =
		serverSession ||
		sessionTarget === "host" ||
		targets.data?.find((target) => target.id === sessionTarget)?.kind === "vm";
	const claude = useClaudeProbe(
		sessionId,
		// not where the server would refuse it (the network only looks, plain HTTP): every refusal is audited
		session?.state === "running" &&
			chatTarget &&
			shellAnswers(access, sessionTarget, targets.data),
	);
	// the words of what Claude does on a server, only where no switch to the chat stands
	const claudeState =
		serverSession && !claude.present ? (claude.state ?? undefined) : undefined;
	const [chosen, setChosen] = useState<{ id: string; view: ViewChoice }>(
		() => ({
			id: sessionId,
			view: view === "chat" ? "chat" : readViewChoice(sessionId),
		}),
	);
	const viewChoice =
		chosen.id === sessionId ? chosen.view : readViewChoice(sessionId);
	const chooseView = (next: ViewChoice) => {
		writeViewChoice(sessionId, next);
		setChosen({ id: sessionId, view: next });
	};
	// A link to `?view=chat` (a push about this session) while it is already open switches to the chat as well. The choice is
	// written down, then the query leaves the address (same page, so the window keeps its key): a reload, a saved desktop layout
	// or the next click on "Terminal" must not be overruled by the old link.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the address is the trigger
	useEffect(() => {
		if (view !== "chat") return;
		chooseView("chat");
		const url = new URL(router.state.location.href, "http://neo.invalid");
		url.searchParams.delete("view");
		router.history.replace(`${url.pathname}${url.search}${url.hash}`);
	}, [view]);
	const chat = claude.present && viewChoice === "chat";
	chatShownRef.current = chat;
	// The chat view stays mounted once opened, so its thread survives a switch to the terminal and back.
	const chatSeen = useRef(false);
	if (chat) chatSeen.current = true;
	// A message to Claude that is typed and not sent, or a file still on its way to it, goes with the tab: a step that
	// takes the tab away asks first.
	const unsentMessage = useRef(false);
	const [discard, setDiscard] = useState<{ step: () => void } | null>(null);
	const unlessUnsent = (step: () => void) => {
		if (unsentMessage.current) setDiscard({ step });
		else step();
	};
	const toggle = claude.present
		? { view: viewChoice, onView: chooseView }
		: undefined;
	const openFiles = () => {
		const cwd = session?.cwd || undefined;
		go(
			sessionTarget === "host"
				? filesAddress({ path: cwd, session: sessionId })
				: isServerTarget(sessionTarget)
					? filesAddress({
							server: sessionTarget,
							path: cwd,
							session: sessionId,
						})
					: filesRemoteHref(sessionTarget, cwd, sessionId),
		);
	};
	// Types `cd` into the session, which only its controller may do. Ctrl-E and Ctrl-U first clear a half-typed command line of
	// the shell, so the `cd` is not appended to it. (It still types into whatever runs in the foreground: a password
	// prompt or an editor would get the text; see docs/files-browser.md.)
	const openInTerminal = (path: string) => {
		// Quoting does not neutralise a newline or Ctrl-C typed into a pty: such a folder is not typed.
		if (hasControlChars(path)) {
			toast("That folder's name has control characters", {
				kind: "error",
				sub: "It is not typed into the terminal.",
			});
			return;
		}
		socketRef.current?.send(`\u0005\u0015cd ${shellQuote(path)}\r`);
		if (!chatShownRef.current) termRef.current?.focus();
	};
	// The Files app's "Open this folder in the terminal" reaches this session through here, only while this device controls it.
	const openInTerminalRef = useRef(openInTerminal);
	openInTerminalRef.current = openInTerminal;
	useEffect(() => {
		if (!interactive) return;
		return registerTerminalCd(sessionId, (path) =>
			openInTerminalRef.current(path),
		);
	}, [interactive, sessionId]);

	// Files pasted, dropped or chosen, and pictures pasted with a note's text: each is uploaded to the machine the session
	// runs on, then the paths are typed into the session (bracketed paste, no Enter) in one go. The terminal stays usable
	// meanwhile; every file has its toast.
	const uploadFile = (file: File) =>
		uploadPasteFile({ sessionId, device: device.id, file });
	const uploadOne = async (file: File): Promise<string | undefined> => {
		const label = labelOf(file);
		const busy = toast(`Uploading ${label}…`, { kind: "busy" });
		try {
			const { path } = await uploadFile(file);
			busy.replace(`Pasted as ${path}`, {
				kind: "success",
				sub: label === "file" ? undefined : label,
				duration: 8000,
				action: {
					label: "Copy path",
					onClick: () => {
						copyText(path).catch(() =>
							toast("The browser did not allow copying", { kind: "error" }),
						);
					},
				},
			});
			return path;
		} catch (error) {
			busy.replace(`${label} was not pasted`, {
				kind: "error",
				sub: error instanceof PasteError ? error.message : "The upload failed",
				duration: 8000,
			});
			return undefined;
		}
	};
	// The terminal the paste went into: if the page has moved on (another session, the window closed) while it uploaded,
	// the paths are shown but not typed anywhere.
	const typeInto = (
		target: XtermHandle | null,
		text: string,
		paths: readonly string[],
	) => {
		const refused =
			target === null || termRef.current !== target
				? "the terminal was closed"
				: !interactiveRef.current
					? lostRef.current
						? "the connection was lost"
						: "control of the session moved"
					: null;
		if (refused || target === null) {
			toast(`The paths were not typed: ${refused}`, {
				kind: "warn",
				sub: paths.join(" "),
				duration: 10_000,
			});
			return;
		}
		target.paste(text);
		if (!chatShownRef.current) target.focus();
	};
	onFilesRef.current = (files) => {
		if (!interactiveRef.current) {
			toast("Files are not pasted into this session", {
				kind: "warn",
				sub: "This device only watches it. Take it over first.",
			});
			return;
		}
		const problem = pasteProblem(files);
		if (problem) {
			toast(problem, { kind: "error" });
			return;
		}
		const target = termRef.current;
		void (async () => {
			const paths: string[] = [];
			for (const file of files) {
				const path = await uploadOne(file);
				if (path) paths.push(path);
			}
			if (paths.length > 0) typeInto(target, pastePaths(paths), paths);
		})();
	};
	// Why pictures cannot go into this session at all: only the text can.
	const noPictures = () =>
		!interactiveRef.current
			? "This device only watches the session. Take it over first."
			: targets.data?.find((t) => t.id === sessionTarget)?.kind === "container"
				? "Pictures cannot be uploaded into a container's shell."
				: null;
	onPlainPicturesRef.current = () => {
		if (noPictures()) return;
		// a touch screen and a Mac have no Shift+Insert
		const shiftInsert = !isMac() && !window.matchMedia(TOUCH_QUERY).matches;
		toast(
			shiftInsert
				? "To paste the pictures too, press Shift+Insert."
				: "The pictures were not pasted.",
			{ duration: 8000 },
		);
	};
	// A paste from a note: the pictures are uploaded one after the other, then the text is typed with their paths, and one
	// message says what became of all of them.
	onPicturesRef.current = ({ pictures, leftOut }, text) => {
		const target = termRef.current;
		const refused = noPictures();
		if (refused) {
			// A device that only watches types nothing at all.
			const typed = interactiveRef.current;
			if (typed) target?.paste(withPaths(text, []));
			toast(typed ? "The pictures were not taken" : "The text was not pasted", {
				kind: "warn",
				sub: typed ? `${refused} The text was pasted without them.` : refused,
			});
			return;
		}
		const count = pictures.length + leftOut.kind + leftOut.limit;
		const busy =
			pictures.length > 0
				? toast(`Uploading ${picturesOf(pictures.length)}…`, { kind: "busy" })
				: null;
		void (async () => {
			const uploaded: { line: number; path: string }[] = [];
			const reasons = new Set<string>();
			if (leftOut.limit > 0)
				reasons.add("At most 10 pictures and 20 MB per paste.");
			if (leftOut.kind > 0)
				reasons.add("Only PNG, JPEG, GIF and WebP pictures can be pasted.");
			for (const { line, file } of pictures) {
				try {
					uploaded.push({ line, path: (await uploadFile(file)).path });
				} catch (error) {
					const why =
						error instanceof PasteError ? error.message : "The upload failed";
					reasons.add(`${why.replace(/\.$/, "")}.`);
				}
			}
			const paths = uploaded.map((p) => p.path);
			const report = (message: string, options: ToastOptions) =>
				busy ? busy.replace(message, options) : toast(message, options);
			const copy = {
				label: paths.length === 1 ? "Copy path" : "Copy paths",
				onClick: () => {
					copyText(paths.join(" ")).catch(() =>
						toast("The browser did not allow copying", { kind: "error" }),
					);
				},
			};
			// Gone while it uploaded: the terminal is another one, or closed, or another device has control.
			const gone =
				target === null || termRef.current !== target
					? "The terminal was closed."
					: !interactiveRef.current
						? lostRef.current
							? "The connection was lost."
							: "Control of the session moved."
						: null;
			if (gone || target === null) {
				report("The text was not pasted", {
					kind: "warn",
					sub: [
						gone,
						...reasons,
						...(paths.length > 0 ? [`Uploaded: ${paths.join(" ")}`] : []),
					].join(" "),
					action: paths.length > 0 ? copy : undefined,
				});
				return;
			}
			target.paste(withPaths(text, uploaded));
			if (!chatShownRef.current) target.focus();
			const missing = count - paths.length;
			if (missing === 0) {
				report(
					`${picturesOf(count)} pasted as ${count === 1 ? "a path" : "paths"}`,
					{ kind: "success", duration: 8000, action: copy },
				);
				return;
			}
			const why = [...reasons].join(" ");
			if (paths.length === 0)
				report(
					`${picturesOf(missing)} ${missing === 1 ? "was" : "were"} not pasted`,
					{
						kind: "warn",
						sub: `${why} The text was pasted without ${missing === 1 ? "it" : "them"}.`,
					},
				);
			else
				report(`${paths.length} of ${count} pictures pasted as paths`, {
					kind: "warn",
					sub: why,
					action: copy,
				});
		})();
	};

	// Closing a terminal window or tab asks whether to kill the session or leave it running. A session this page never
	// connected to, or that has ended, closes without asking; so does one this device has already detached from.
	const [connected, setConnected] = useState(false);
	useEffect(() => {
		if (socket.state === "live") setConnected(true);
	}, [socket.state]);
	const askable =
		connected &&
		session?.state !== "ended" &&
		socket.state !== "ended" &&
		socket.state !== "missing" &&
		socket.state !== "detached";
	const [closeAsk, setCloseAsk] = useState<{
		id: string;
		name: string;
		busy?: boolean;
		error?: string;
		/** The kill did not reach the session's computer. */
		unreached?: boolean;
	} | null>(null);
	const calls = useCloseCalls();
	const contextOf = useSessionContext(sessions.data);
	const askedRow = sessions.data?.find((s) => s.id === closeAsk?.id);
	/** The computer of the session the close question is about. */
	const askedWhere = askedRow
		? whereOf(contextOf(askedRow), askedRow)
		: undefined;
	// Closing the window asks once, about every running session among its tabs.
	const windowClose = useWindowClose({
		sessions: sessions.data,
		device,
		busy: closeAsk !== null,
		current: { id: sessionId, session, askable, detach: socket.detach },
	});

	// In a window the sessions are tabs of that window: Detach (like Close tab) takes the tab away and does not close the
	// window, which is named by its app; the session is named by its tab. Without a window (the classic view) Detach leaves
	// for the sessions manager and the tab stays.
	const detach = () => {
		if (win) {
			unlessUnsent(() => finishTabClose(sessionId));
			return;
		}
		// asked before the socket lets go; having asked, the screen that is left does not ask again (`DONE`)
		const leave = (state?: typeof DONE) => {
			socket.detach();
			go(tw.href("/terminal/sessions"), state);
		};
		if (unsentMessage.current) setDiscard({ step: () => leave(DONE) });
		else leave();
	};
	/** Takes a tab away; the one on screen is detached and the next one (or Sessions) opens. */
	const finishTabClose = (id: string) => {
		close(id);
		if (id !== sessionId) return;
		socket.detach();
		// `place`: where the tab was, also when the stored list has dropped it already
		const next = neighbour(
			tabs.filter((t) => t !== id),
			place.current,
		);
		// closing the tab was the owner's step, already asked about where it ends something: the tab is gone, so there is
		// nothing to keep the screen for
		go(tw.href(next ? `/terminal/${next}` : "/terminal/sessions"), DONE);
	};
	const closeTab = (id: string) => {
		const listedTab = sessions.data?.find((s) => s.id === id);
		const asks =
			listedTab?.state === "running" && (id !== sessionId || askable);
		// where it asks, the question about an unsent message comes with the answer (`answerClose`)
		if (asks) setCloseAsk({ id, name: titleOf(listedTab).full });
		else if (id === sessionId) unlessUnsent(() => finishTabClose(id));
		else finishTabClose(id);
	};
	// The question goes by what is true now: a tab dragged to another window takes its question along.
	const sessionNow = useSessionNow(device, { id: sessionId, session });
	const askedNow = closeAsk ? sessionNow(closeAsk.id) : undefined;
	const askedMoved = askedNow?.here === false && !closeAsk?.busy;
	useEffect(() => {
		if (askedMoved) setCloseAsk(null);
	}, [askedMoved]);
	const askedBy = useSeenController(closeAsk?.id, askedNow?.controlledBy);
	/** A tab whose session left neod's list goes; once another page took this one's place, only the tab. */
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const tabGone = (id: string) => {
		if (mounted.current) finishTabClose(id);
		else close(id);
	};

	// The owner ended it somewhere else (another window or device): neod keeps no row of it, so there is nothing to show
	// and nothing to remove, and the tab goes. So it does for one taken off the list there, which is not called ended: it
	// may still run, and for an ended one the owner removed there. Only one that ended by itself and went after its day
	// keeps its screen and its tab until the owner closes the tab.
	const inList = sessions.data?.some((s) => s.id === sessionId);
	const wasListed = useRef<string | undefined>(undefined);
	if (inList) wasListed.current = sessionId;
	// Ended as far as this window knows: its socket was told so, or the list said so (the socket may have let go before).
	const knownEnded =
		socket.state === "ended" ||
		(seen.current?.id === sessionId && seen.current.state === "ended");
	// No row now for a session this window has had: from a list, from its socket, or only as "it has ended" (it attached
	// too late for more, and the first list came after the row was gone).
	const rowGone =
		inList === false &&
		(wasListed.current === sessionId ||
			socket.session !== null ||
			socket.state === "ended");
	// The socket of an ended session is closed already: whether the owner took the row or its day was over, neod says.
	const dropped = rowGone && knownEnded && socket.gone === null;
	const asked = useQuery({
		queryKey: ["terminal", "gone", sessionId],
		queryFn: () => trpcClient.terminal.sessions.gone.query({ id: sessionId }),
		enabled: dropped,
		staleTime: 0,
		gcTime: 0,
		// asked until neod answers, however bad the line; a refusal is an answer
		retry: (_, error) => shouldRetry(0, error),
	});
	const gone = socket.gone ?? (dropped ? (asked.data?.why ?? null) : null);
	const takenAway =
		rowGone &&
		(knownEnded || socket.state === "missing") &&
		gone !== null &&
		(unlisted === undefined || gone === TERMINAL_GONE.removed);
	// The stored list of tabs is not asked: another page, or this window's title bar, drops a session no list holds as
	// soon as it sees that, which can be before neod has said why. This screen shows it all the same.
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, when it turns out to be gone
	useEffect(() => {
		if (!takenAway) return;
		// Said for an end or a forget from elsewhere: one made here has its own message. A removed row needs none, it had
		// ended and the owner took it away.
		if (gone === TERMINAL_GONE.killed) {
			if (!takeEndedHere(sessionId)) toast(`“${name}” was ended`);
		} else if (gone === TERMINAL_GONE.forgotten) {
			if (!takeForgottenHere(sessionId))
				toast("This session is no longer in the list.");
		}
		finishTabClose(sessionId);
	}, [takenAway]);
	const answerClose = async (choice: CloseChoice) => {
		const ask = closeAsk;
		if (!ask) return;
		// Also while a kill runs: its result is then said as a toast.
		if (choice === "cancel") {
			calls.stop();
			setCloseAsk(null);
			return;
		}
		const at = sessionNow(ask.id);
		if (!at.here) {
			setCloseAsk(null);
			return;
		}
		if (choice === "force") {
			if (at.controlledBy !== undefined) return;
			calls.stop();
			setCloseAsk(null);
			if (await calls.forget(ask.id, ask.name)) tabGone(ask.id);
			return;
		}
		if (choice === "kill") {
			if (at.controlledBy !== undefined || ask.busy) return;
			setCloseAsk({ ...ask, busy: true, error: undefined });
			const killed = await calls.kill(ask.id, ask.name, (error) =>
				// Still running: the dialog stays with the reason, and the tab with it.
				setCloseAsk({
					...ask,
					busy: false,
					error: killFailure(error),
					unreached: ask.unreached || notReached(error),
				}),
			);
			if (!killed) return;
		} else {
			calls.stop();
		}
		setCloseAsk(null);
		// left running, it is a plain close of the tab, whichever way the question was opened; a killed session takes its
		// message with it
		if (choice !== "kill" && ask.id === sessionId)
			unlessUnsent(() => finishTabClose(ask.id));
		else finishTabClose(ask.id);
	};

	/** "Kill session…" of a tab's menu always asks, whatever state this view of the session is in. */
	const killTab = (id: string) => {
		const listedTab = sessions.data?.find((s) => s.id === id);
		if (listedTab?.state !== "running") return;
		setCloseAsk({ id, name: titleOf(listedTab).full });
	};
	/** "Close session" of the cards: off neod's list at once, without a second question. */
	const [closing, setClosing] = useState(false);
	const closeSession = () => {
		setClosing(true);
		void forgetSession(sessionId)
			.then(
				() => tabGone(sessionId),
				(error: unknown) => {
					// it answers again and the session runs there: the usual question
					if (neoCode(error) === "CONFLICT") killTab(sessionId);
					else toast.error(`“${name}” was not closed`, error);
				},
			)
			.finally(() => setClosing(false));
	};
	const actions = useSessionActions(sessions.data);
	const strip = {
		currentId: sessionId,
		tabs,
		sessions: sessions.data,
		past,
		device,
		onOpen: (id: string) => go(tw.href(`/terminal/${id}`)),
		onClose: closeTab,
		onKill: killTab,
		onAction: (action: "detach" | "forget" | "remove", of: TerminalSession) => {
			if (action === "detach") actions.detach([of]);
			else if (action === "forget") actions.forget(of);
			else {
				actions.remove(of);
				finishTabClose(of.id);
			}
		},
		onReorder: reorder,
		colourOf,
		commandWindow: starter.window,
		newTab: (
			<NewTabButton
				starter={starter}
				active={sessions.data?.find((s) => s.id === sessionId)}
			/>
		),
	};

	// In a window the open sessions are the window's title bar (each Terminal window has its own tabs).
	useScreen(
		win
			? {
					title: "Terminal",
					titleBar: (
						<TabStrip {...strip} moves={moves} windowNumber={tw.number} />
					),
				}
			: null,
	);

	const openHistory = () =>
		go(tw.href(`/terminal/${sessionId}`, { history: true }));
	const closeHistory = () => go(tw.href(`/terminal/${sessionId}`));
	const swipe = useSwipeToHistory(
		isDesktop || history ? undefined : openHistory,
	);

	return (
		<section className="trm-ws" aria-label="Terminal">
			{isDesktop ? (
				<div className="trm-top">
					{win ? null : <TabStrip {...strip} />}
					<Toolbar
						sessionId={sessionId}
						role={socket.role}
						live={socket.state === "live"}
						fontSize={settings.fontSize}
						scheme={settings.scheme}
						onFontSize={(fontSize) => update({ fontSize })}
						onScheme={(scheme) => update({ scheme })}
						renderer={renderer}
						onRenderer={setRenderer}
						onTakeover={socket.takeover}
						onStepDown={socket.stepDown}
						onDetach={detach}
						filesAvailable={filesAvailable}
						filesTip={filesAccessNow.text}
						onOpenFiles={openFiles}
						onClipboard={() => setClipboardOpen(true)}
						onAttach={(files) => onFilesRef.current(files)}
						view={toggle?.view}
						onView={toggle?.onView}
						claudeState={claudeState}
					/>
				</div>
			) : (
				<PhoneHeader
					tabs={tabs}
					onClose={closeTab}
					onReorder={reorder}
					unlisted={unlisted !== undefined}
					session={tagged}
					socket={socket}
					name={name}
					colour={colour}
					sessionId={sessionId}
					sessions={sessions.data}
					device={device}
					onOpen={(id) => go(tw.href(`/terminal/${id}`))}
					onBack={onPhone ? host?.back : undefined}
					onDetach={detach}
					onHistory={openHistory}
					filesAvailable={filesAvailable}
					filesTip={filesAccessNow.text}
					onOpenFiles={openFiles}
					onClipboard={() => setClipboardOpen(true)}
					onAttach={(files) => onFilesRef.current(files)}
					view={toggle?.view}
					onView={toggle?.onView}
				/>
			)}
			<div className="trm-main">
				<div className="trm-stage" {...(chat ? {} : swipe)}>
					<div
						className={clsx("trm-term", socket.state !== "live" && "is-dim")}
						hidden={chat}
					>
						<div className="trm-xt" ref={hostRef} />
					</div>
					{colour ? (
						<div
							className="trm-frame"
							{...colourMark(colour)}
							aria-hidden="true"
						/>
					) : null}
					{chatSeen.current && claude.present ? (
						<div className="cv-stage" hidden={!chat}>
							<ClaudeChatView
								terminalId={sessionId}
								active={chat}
								onShowTerminal={() => chooseView("terminal")}
								sessionName={name}
								unsentRef={unsentMessage}
								computer={serverSession ? server?.name : undefined}
							/>
						</div>
					) : null}
					<Overlay
						socket={socket}
						name={name}
						session={session ?? undefined}
						sessionId={sessionId}
						controllerLabel={session?.controller?.device.label}
						startHere={session ? tw.href(startHereHref(session)) : undefined}
						server={server}
						serverRemoved={serverRemoved}
						unlisted={unlisted}
						away={
							away
								? {
										where,
										// an open chat of a saved server keeps what it shows; the card would cover it
										small: waits || attached.current || (serverSession && chat),
										wait: () => setWaits(true),
									}
								: undefined
						}
						cameBack={cameBack}
						closeSession={
							session?.state === "running" ? closeSession : undefined
						}
						closing={closing}
						closeTab={() => closeTab(sessionId)}
					/>
					{history ? (
						<HistoryViewer
							sessionId={sessionId}
							gapMs={socket.gapMs}
							rows={size.rows}
							lines={session?.scrollbackLines}
							onClose={closeHistory}
						/>
					) : null}
				</div>
			</div>
			<FromNoteBar note={fromNote} />
			{server?.kept && !chat ? <KeptNote server={server} /> : null}
			{isDesktop ? (
				<StatusBar
					unlisted={unlisted !== undefined}
					server={server}
					socket={socket}
					name={name}
					session={tagged}
					device={device}
					size={size}
					colour={colour}
				/>
			) : // The chat view is read only: there is no key bar to type into it and no terminal size to show.
			chat ? (
				<SessionAnswerTag session={tagged} />
			) : (
				<>
					<PhoneStatus
						colour={colour}
						target={
							colour && session
								? (server?.name ??
									targets.data?.find((t) => t.id === session.target)?.label)
								: undefined
						}
						unlisted={unlisted !== undefined}
						session={tagged}
						socket={socket}
						size={size}
						fontSize={settings.fontSize}
						onFontSize={(fontSize) => update({ fontSize })}
						claudeState={claudeState}
					/>
					<PhoneKeyBar
						onSend={socket.send}
						mods={mods}
						onMods={setMods}
						disabled={!interactive}
					/>
				</>
			)}
			<ClipboardPanel
				sessionId={sessionId}
				open={clipboardOpen}
				onOpenChange={setClipboardOpen}
				autoCopies={socket.role === "controller"}
			/>
			{windowClose}
			{actions.dialog}
			{starter.dialog}
			{discard ? (
				<DiscardDialog
					text="What you typed or attached for Claude and did not send is lost."
					onKeep={() => setDiscard(null)}
					onDiscard={() => {
						setDiscard(null);
						discard.step();
					}}
				/>
			) : null}
			{closeAsk ? (
				<CloseTerminalDialog
					name={closeAsk.name}
					where={askedWhere}
					kept={sessions.data?.find((s) => s.id === closeAsk.id)?.kept}
					busy={closeAsk.busy}
					error={closeAsk.error}
					controlledBy={askedBy}
					unsent={closeAsk.id === sessionId && unsentMessage.current}
					silent={
						closeAsk.unreached ||
						isSilent(sessions.data?.find((s) => s.id === closeAsk.id)) ||
						(closeAsk.id === sessionId && away)
					}
					onChoice={(choice) => void answerClose(choice)}
				/>
			) : null}
		</section>
	);
}

import type {
	AssistantChat,
	AssistantModel,
	AutonomyLevel,
	ChatState,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/components/icons";
import { DONE, type GoState } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/features/docker/StackMenu";
import {
	useAppHost,
	useImmersive,
	useWideLayout,
} from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { useKeepMounted, useWindow } from "@/lib/window";
import { AppAccessBanner } from "./AppAccessBanner";
import { useWaitingFiles } from "./Attachments";
import {
	type AssistantApi,
	AssistantApiContext,
	AssistantTransportContext,
	type AssistantTransportFactory,
	useAssistantApi,
} from "./api";
import { filedOf, type Waiting } from "./attach";
import { Banners } from "./Banners";
import { ChatHeader } from "./ChatHeader";
import { ChatRail, type PaneName } from "./ChatRail";
import { Composer } from "./Composer";
import { renderConsolePane } from "./ConsolePane";
import { ContextRing } from "./ContextRing";
import {
	type ControlMode,
	type ControlRequest,
	controlMode,
	settleRequest,
	startRequest,
} from "./console-control";
import { lastFailure } from "./failure";
import { Glyph } from "./icons";
import { type Draft, EMPTY_DRAFT, piecesOf, track } from "./pasted";
import {
	announceChatsChanged,
	useAssistantConfig,
	useAssistantSettings,
	useAssistantWatch,
} from "./queries";
import { isActiveState, type RunView, toUiMessages } from "./run-view";
import { describeSendError } from "./send-error";
import { useAssistantSidebarSlot } from "./sidebar-slot";
import { approvalAccess, composerBlock } from "./slot";
import { Thread } from "./Thread";
import { screenStep } from "./tools";
import { conversationMarkdown, exportFileName } from "./transcript";
import { chatKey, SendRefused, useAssistantChat } from "./useAssistantChat";
import { computeBanners } from "./warnings";
import { drivenMachine, openApprovals } from "./watch";
import "./assistant.css";

/**
 * What the console pane (milestone A9) gets. The page owns the header, the run state and Take over / Hand back; the pane draws
 * the live screen of `machine` and the Assistant's last action, from `run`, and follows `state` (view-only while the Assistant
 * drives, interactive while `state` is "paused"). It must show no agent marker when `state` is not an active run.
 */
export type ConsoleSlotContext = {
	chatId: string;
	machine: string | null;
	state: ChatState;
	/** Who holds the console, from the run state and the owner's unanswered Take over or Hand back (the header shows the same). */
	mode: ControlMode;
	run: RunView;
	phone: boolean;
	/** Asks the run to pause at the next step boundary. Resolves false when it could not be asked (the page shows why). */
	takeOver(): Promise<boolean>;
	handBack(): Promise<boolean>;
	stop(): void;
	close(): void;
};

/** What a pane (memory, house rules, settings; milestone A10) gets. `openChat` jumps to a chat (a memory entry's source). */
export type PaneSlotContext = {
	name: PaneName;
	close(): void;
	openChat(id: string): void;
	/** Leaves the open chat for a new one (after "Delete all chats" the address may name a chat that is gone). */
	newChat(): void;
};

export type AssistantPageProps = {
	/** "window" in an app frame (the Desktop's window, the phone's app screen), "page" in the classic view. */
	mode: "window" | "page";
	/**
	 * Controlled: the open chat's id (null: a new chat). Without it the page keeps its own. A pane's address leaves it undefined: the
	 * chat that was open stays under the pane.
	 */
	chatId?: string | null;
	onChatChange?(id: string | null, state?: GoState): void;
	/** Controlled by the address: the open pane (null: none). Without it the page keeps its own. */
	pane?: PaneName | null;
	/** The pane to open, or null to close it back to `chatId` (the open chat). */
	onPaneChange?(name: PaneName | null, chatId: string | null): void;
	/** A compact app frame (the phone): the plain address is the chat list, and the page shows the rail alone. */
	list?: boolean;
	/** Controlled by the address (a compact frame: the console is the chat's second screen). Without it the page keeps its own. */
	consoleOpen?: boolean;
	onConsoleChange?(open: boolean, chatId: string): void;
	/** The phone layout (rail as a sheet, console as a sheet, one combined chip). Default: the viewport is under 720 px. */
	phone?: boolean;
	/** The console pane. Default: `ConsolePane`, the Machines console with the Assistant's overlay. */
	renderConsole?(context: ConsoleSlotContext): ReactNode;
	/** The memory, house rules and settings panes. Without it the page shows a placeholder. */
	renderPane?(context: PaneSlotContext): ReactNode;
	/** For tests and the demo: the data layer to use instead of the real one. */
	api?: AssistantApi;
	transportFactory?: AssistantTransportFactory;
};

const PANE_TITLES: Record<PaneName, string> = {
	memory: "Memory",
	rules: "House rules",
	settings: "Settings",
	apps: "Access to apps",
};

/** The Assistant: chat rail, header, thread, prompt bar, banners, console slot and panes slot. The same component serves the Desktop window and the classic page. */
export function AssistantPage(props: AssistantPageProps) {
	const { api, transportFactory, ...rest } = props;
	const view = <AssistantView {...rest} />;
	const withApi = api ? (
		<AssistantApiContext.Provider value={api}>
			{view}
		</AssistantApiContext.Provider>
	) : (
		view
	);
	return transportFactory ? (
		<AssistantTransportContext.Provider value={transportFactory}>
			{withApi}
		</AssistantTransportContext.Provider>
	) : (
		withApi
	);
}

const NEW = "new";

/** A wide native window opens its console pane by itself from this width of the page (chat 420 and console 340). */
const CONSOLE_FITS = 760;

/** The settings pane draws its key field once the key status is read: look for it for a moment, then scroll to it and focus it. */
function focusKeyField(): void {
	let tries = 0;
	const timer = setInterval(() => {
		const field = document.getElementById("asst-key-input");
		tries += 1;
		if (field) {
			field.scrollIntoView?.({ block: "center" });
			field.focus();
		}
		if (field || tries >= 40) clearInterval(timer);
	}, 50);
}

function useNow(everyMs: number) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), everyMs);
		return () => clearInterval(timer);
	}, [everyMs]);
	return now;
}

function AssistantView(
	props: Omit<AssistantPageProps, "api" | "transportFactory">,
) {
	const api = useAssistantApi();
	const queryClient = useQueryClient();
	const isDesktop = useWideLayout();
	const phone = props.phone ?? !isDesktop;
	const win = useWindow();
	// In a native app frame the rail is the window's sidebar (wide) or the root screen (compact), and the address is the screen.
	const host = useAppHost();
	const native = host !== null;
	const compact = native && phone;
	const inSidebar = native && !phone && host.kind === "window";
	// A narrow desktop window has no navigation bar (only the phone does): a chat and a pane carry their own way up to the list.
	const windowBack = compact && host.kind === "window";
	const sidebarSlot = useAssistantSidebarSlot(win?.id);
	const root = useRef<HTMLDivElement>(null);
	const watch = useAssistantWatch();
	const settings = useAssistantSettings();
	const config = useAssistantConfig();
	const now = useNow(30_000);

	// The open chat: controlled by the address when the host gives it, else kept here.
	const [own, setOwn] = useState<string | null>(null);
	const chatId = props.chatId !== undefined ? props.chatId : own;
	// The address moves the open chat (a link, Back); a pane's address names none, and the chat that was open stays under it.
	useEffect(() => {
		if (props.chatId !== undefined) setOwn(props.chatId);
	}, [props.chatId]);
	const open = useCallback(
		(id: string | null, state?: GoState) => {
			setOwn(id);
			if (state) props.onChatChange?.(id, state);
			else props.onChatChange?.(id);
		},
		[props.onChatChange],
	);

	// A new chat's model and level, until its first send creates it.
	// Until one is picked, the settings' defaults; a pick stays, whatever is read again.
	const [pickedModel, setDraftModel] = useState<AssistantModel>();
	const [pickedLevel, setDraftLevel] = useState<AutonomyLevel>();
	const draftModel = pickedModel ?? settings.defaultModel;
	const draftLevel = pickedLevel ?? settings.defaultLevel;

	// The chat the first send (or the first upload) makes: once, however many ask.
	const making = useRef<Promise<AssistantChat> | null>(null);
	/** The id of the chat this page just made for a new chat's first send or first file: the text and files typed so far stay with it. */
	const createdId = useRef<string | null>(null);
	const make = useCallback(() => {
		making.current ??= api.chats.create({
			model: draftModel,
			level: draftLevel,
		});
		making.current.then(
			(created) => {
				createdId.current = created.id;
			},
			() => undefined,
		);
		return making.current;
	}, [api, draftModel, draftLevel]);
	useEffect(() => {
		if (chatId !== null) making.current = null;
	}, [chatId]);

	/** The chat made for a first message the server refused, then removed again: its draft is the new chat's draft. */
	const discarded = useRef<string | null>(null);
	const chat = useAssistantChat({
		chatId,
		watched: chatId ? watch.chats[chatId] : undefined,
		create: make,
		onCreated: open,
		onDiscarded: (id) => {
			discarded.current = id;
			making.current = null;
			createdId.current = null;
			open(null);
			announceChatsChanged();
		},
	});
	const noKey = !config.keySet;
	const model = chat.chat?.model ?? draftModel;
	const level = chat.chat?.level ?? draftLevel;
	const streaming = chat.status === "submitted" || chat.status === "streaming";

	// What the run waits for, from the watch (a reload reads it from `chats.get` first): the cards that wait.
	const pending = openApprovals({
		watch,
		chatId,
		stored: chat.stored?.approvals,
		state: chat.state,
	});

	// ---- layout state ------------------------------------------------------------------------------------------
	// The screen of a machine, by run: what the owner chose for it, or that it opened because the run used a screen.
	const [screens, setScreens] = useState<Readonly<Record<string, boolean>>>({});
	/** The chats whose screen pane the owner opened by hand: it stays until they close it. */
	const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
	const [railSheet, setRailSheet] = useState(false);
	const [railChoice, setRailChoice] = useState<"full" | "slim" | null>(null);
	const [paneLocal, setPaneLocal] = useState<PaneName | null>(null);
	const [width, setWidth] = useState(1400);
	const [box, setBox] = useState<number | null>(null);
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	// biome-ignore lint/correctness/useExhaustiveDependencies: a change of the frame shuts the sheet
	useEffect(() => {
		setRailSheet(false);
	}, [phone]);
	useEffect(() => {
		const el = root.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			setWidth(el.clientWidth);
			const measured = entries.at(-1)?.contentRect.width;
			if (measured) setBox(measured);
		});
		observer.observe(el);
		setWidth(el.clientWidth);
		return () => observer.disconnect();
	}, []);
	// A run is what follows one message of the owner. Its screen pane opens by itself only when a step of it uses a
	// machine's screen, and only where there is room beside the chat; an older chat opens nothing.
	const usesScreen = isActiveState(chat.state) && screenStep(chat.messages);
	const runKey = `${chatId}:${chat.messages.findLast((m) => m.role === "user")?.id ?? ""}`;
	const auto =
		usesScreen && !phone && (!inSidebar || box === null || box >= CONSOLE_FITS);
	useEffect(() => {
		if (auto)
			setScreens((now) => (runKey in now ? now : { ...now, [runKey]: true }));
	}, [auto, runKey]);
	const byHand = chatId !== null && kept.has(chatId);
	const conOpen = props.consoleOpen ?? screens[runKey] ?? (byHand || auto);
	const onConsoleChange = props.onConsoleChange;
	const changeConsole = useCallback(
		(next: boolean) => {
			if (props.consoleOpen !== undefined) {
				if (chatId) onConsoleChange?.(next, chatId);
				return;
			}
			setScreens((now) => ({ ...now, [runKey]: next }));
			if (chatId)
				setKept((now) => {
					const after = new Set(now);
					if (next) after.add(chatId);
					else after.delete(chatId);
					return after;
				});
		},
		[props.consoleOpen, onConsoleChange, chatId, runKey],
	);
	// The pane: the address decides when the host gives it, else the page keeps its own.
	const pane = props.pane !== undefined ? props.pane : paneLocal;
	const onPaneChange = props.onPaneChange;
	const changePane = (name: PaneName | null) => {
		if (props.pane !== undefined) onPaneChange?.(name, chatId);
		else setPaneLocal(name);
	};
	/** Leaving the pane for another chat or a new one: the address of that chat does it when the address holds the pane. */
	const clearPane = () => {
		if (props.pane === undefined) setPaneLocal(null);
	};
	const slim =
		!native &&
		!phone &&
		(railChoice ? railChoice === "slim" : conOpen ? width < 1290 : width < 760);

	// ---- the composer --------------------------------------------------------------------------------------------
	const drafts = useRef(new Map<string, string>());
	const [text, setText] = useState("");
	const draftKey = chatId ?? NEW;
	/** By chat: what of its draft was pasted or dropped. */
	const marks = useRef(new Map<string, Draft>());
	/** The marks of this chat's draft, brought to the text it has now: a change not seen counts as pasted. */
	const marked = () => {
		const draft = marks.current.get(draftKey) ?? EMPTY_DRAFT;
		return draft.value === text ? draft : track(draft, text, false);
	};
	const write = (value: string, typed: boolean) => {
		marks.current.set(draftKey, track(marked(), value, typed));
		setText(value);
	};
	const lastKey = useRef(draftKey);
	/** The files waiting in a chat the owner left, by chat: a file belongs to the chat it was uploaded into. */
	const fileDrafts = useRef(new Map<string, Waiting[]>());

	const [notice, setNoticeText] = useState<string | null>(null);
	const ensureChat = useCallback(async () => {
		if (chatId) return chatId;
		const created = await make();
		open(created.id);
		return created.id;
	}, [chatId, make, open]);
	const files = useWaitingFiles(
		ensureChat,
		(message) => setNoticeText(message),
		config.attachments,
	);
	const [sending, setSending] = useState(false);
	// Words and files that wait, in this chat or one the owner left: they live in this page only. Those of a chat that was
	// deleted (here or on another device) can no longer be reached, so they keep nothing.
	const reachable = (key: string) =>
		key === NEW || !watch.ready || key in watch.chats;
	useKeepMounted(
		text.trim() !== "" ||
			files.list.length > 0 ||
			[...drafts.current].some(
				([key, draft]) => reachable(key) && draft.trim() !== "",
			) ||
			[...fileDrafts.current].some(
				([key, list]) => reachable(key) && list.length > 0,
			),
		// every Assistant address is this page: going to the chat list loses nothing, but a file still on its way up does not
		// arrive once its chat is left
		files.list.some((file) => file.state === "uploading") ? "loses" : "safe",
	);

	// Another chat has its own words and its own files. The one exception: the chat this page made for a new chat's first file or
	// first send is the same compose box, so what was typed and attached stays.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a change of chat swaps the draft
	useEffect(() => {
		if (lastKey.current === draftKey) return;
		const carried =
			(lastKey.current === NEW && draftKey === createdId.current) ||
			(draftKey === NEW && lastKey.current === discarded.current);
		if (!carried) {
			drafts.current.set(lastKey.current, text);
			fileDrafts.current.set(lastKey.current, files.take());
			setText(drafts.current.get(draftKey) ?? "");
			files.restore(fileDrafts.current.get(draftKey) ?? []);
			fileDrafts.current.delete(draftKey);
			drafts.current.delete(draftKey);
		} else {
			// what was pasted goes with the words
			const mark = marks.current.get(lastKey.current);
			if (mark) marks.current.set(draftKey, mark);
			marks.current.delete(lastKey.current);
		}
		lastKey.current = draftKey;
		clearPane();
		setRailSheet(false);
	}, [draftKey]);

	const block = composerBlock({
		chatId,
		slot: watch.slot,
		chats: watch.chats,
		ownState: chat.state === "idle" ? null : chat.state,
	});

	const send = async () => {
		const message = text.trim();
		if (noKey || (!message && files.list.length === 0)) return;
		const pasted = piecesOf(marked(), message);
		const taken = files.take();
		setSending(true);
		setNoticeText(null);
		setText("");
		drafts.current.delete(draftKey);
		try {
			await chat.send(message, {
				attachments: filedOf(taken).map((file) => file.id),
				pasted,
			});
		} catch (error) {
			// The send was refused (no key, another run holds the slot, a file is gone): nothing was stored, so the words and the
			// files come back and the owner reads why in a sentence (never the server's JSON).
			setText(message);
			files.restore(taken);
			setNoticeText(
				error instanceof SendRefused ? error.message : describeSendError(error),
			);
		} finally {
			setSending(false);
		}
	};

	// ---- actions -------------------------------------------------------------------------------------------------
	const run = async (
		action: () => Promise<unknown>,
		failure: string,
	): Promise<boolean> => {
		try {
			await action();
			return true;
		} catch (error) {
			setNoticeText(error instanceof Error ? error.message : failure);
			return false;
		}
	};
	const stopChat = (id: string) =>
		run(() => api.stop(id), "The run could not be stopped.");
	const setLevel = (next: AutonomyLevel) => {
		if (!chatId) return setDraftLevel(next);
		void run(async () => {
			await api.chats.setLevel(chatId, next);
			// Said only once the server took it: a refused change must not leave a line that says Auto is on.
			chat.notify(
				`Autonomy set to ${next === "auto" ? "Auto" : next === "ask" ? "Ask" : "Normal"}.`,
				next === "auto" ? "warn" : "info",
			);
			await queryClient.invalidateQueries({ queryKey: chatKey(chatId) });
		}, "The level could not be changed.");
	};
	const setModel = (next: AssistantModel) => {
		if (!chatId) return setDraftModel(next);
		void run(async () => {
			await api.chats.setModel(chatId, next);
			await queryClient.invalidateQueries({ queryKey: chatKey(chatId) });
		}, "The model could not be changed.");
	};
	const answer = async (
		approvalId: string,
		decision: "allow" | "deny",
		grantMachine: boolean,
		grantWeb?: boolean,
	) => {
		if (!chatId) return;
		await api.approve({
			chatId,
			approvalId,
			decision,
			grantMachine,
			...(grantWeb && { grantWeb: true }),
		});
	};
	const revokeWeb = () => {
		if (!chatId) return;
		chat.notify("Web access for this conversation taken back.");
		void run(
			() => api.revokeWeb({ chatId }),
			"The grant could not be taken back.",
		);
	};
	const remove = async (id: string) => {
		// A refusal reaches the confirm dialog of the chat list, which stays open and shows it.
		await api.chats.remove(id);
		const rest = Object.values(watch.chats).filter((c) => c.id !== id);
		// (a file still on its way up went with the chat: nothing is asked)
		if (id === chatId) open(rest[0]?.id ?? null, DONE);
		// The server tells every tab with `chat-removed`; reading the list again as well covers a stream that is not up.
		announceChatsChanged();
	};

	// The whole chat as a Markdown file. Read with `chats.export`, which leaves the chat's "needs you" mark alone, then saved.
	const exportChat = useCallback(
		async (summary: AssistantChat) => {
			try {
				const detail = await api.chats.export(summary.id);
				const { title, createdAt, level } = detail.chat;
				downloadText(
					exportFileName(title),
					conversationMarkdown(
						{ title, createdAt, level },
						toUiMessages(detail.messages),
					),
					"text/markdown",
				);
			} catch (error) {
				setNoticeText(
					error instanceof Error
						? error.message
						: "The chat could not be exported.",
				);
			}
		},
		[api],
	);

	const state: ChatState = chat.state;

	// Take over and Hand back: the run answers at its next step boundary, so what the owner asked stays until the run's state
	// says it is done. One place (the header and the console pane both read it), so the two never disagree.
	const [request, setRequest] = useState<ControlRequest | null>(null);
	useEffect(() => {
		setRequest((current) => settleRequest(state, current));
	}, [state]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a change of chat drops the request
	useEffect(() => setRequest(null), [chatId]);
	const mode = controlMode(state, request);
	const takeOver = async (): Promise<boolean> => {
		if (!chatId) return false;
		const asked = startRequest("take-over", state, request);
		if (!asked) return false;
		setRequest(asked);
		chat.notify("Taking over. The run pauses at its next step.");
		const ok = await run(() => api.pause(chatId), "Take over failed.");
		if (!ok) setRequest(null);
		return ok;
	};
	const handBack = async (): Promise<boolean> => {
		if (!chatId) return false;
		const asked = startRequest("hand-back", state, request);
		if (!asked) return false;
		setRequest(asked);
		chat.notify(
			"You handed control back. The Assistant continues from the screen as you left it.",
		);
		const ok = await run(() => api.resume(chatId), "Hand back failed.");
		if (!ok) setRequest(null);
		return ok;
	};
	const chats = useMemo(() => Object.values(watch.chats), [watch.chats]);
	const costMicros =
		streaming && chat.run.costMicros !== null
			? chat.run.costMicros
			: (chat.chat?.costMicros ?? 0);
	// The live stream is newer than the watch only while this tab streams; afterwards the watch is the one source.
	const monthMicros =
		(streaming ? chat.run.monthMicros : null) ?? watch.monthMicros;
	const banners = computeBanners({
		chat: chat.chat ? { ...chat.chat, state, costMicros } : null,
		settings,
		monthMicros,
		stepLimit: chat.stepLimit,
		dismissed,
	});
	const access = approvalAccess({
		chatId: chatId ?? NEW,
		slot: watch.slot,
		chats: watch.chats,
		open: pending.length > 0,
	});
	const title = chat.chat?.title.trim() || "New chat";
	const windowTitle =
		title === "New chat" ? "Assistant" : `Assistant — ${title}`;
	useEffect(() => {
		if (!native) win?.setTitle(windowTitle);
	}, [win, native, windowTitle]);
	// A native app declares its screen: the app on the wide frame and on the chat list, the pane's or the chat's name on a
	// pushed screen of a compact frame. The console screen is immersive: no bar of its own, the page's close button goes back.
	const consoleScreen = compact && conOpen && !pane && chatId !== null;
	useScreen(
		native
			? {
					title: !compact
						? windowTitle
						: props.list
							? "Assistant"
							: pane
								? PANE_TITLES[pane]
								: title,
				}
			: null,
	);
	// Only the phone's: a narrow desktop window keeps its title bar (it moves and closes with it).
	useImmersive(consoleScreen && host?.kind === "phone");

	// Ctrl+. toggles the console; Escape closes a sheet.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			const el = root.current;
			if (!el) return;
			const inside =
				el.contains(document.activeElement) ||
				document.activeElement === document.body;
			if (!inside) return;
			if (event.ctrlKey && event.key === ".") {
				event.preventDefault();
				changeConsole(!conOpen);
			} else if (event.key === "Escape" && phone) {
				setRailSheet(false);
				if (conOpen) changeConsole(false);
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [phone, conOpen, changeConsole]);

	// The machine the run drives now (the watch, or `chats.get` after a reload), else the last machine a stored step names, so the
	// console keeps showing it after the run ended.
	const machine =
		drivenMachine({
			watch,
			chatId,
			stored: chat.stored?.machine,
		}) ?? chat.run.machine;
	const used =
		chatId === null
			? null
			: (watch.context[chatId] ?? chat.stored?.context ?? null);
	// The console pane of a wide frame has something to show while a run works or the chat names a machine; an empty one stays shut.
	const consoleUseful = phone || machine !== null || isActiveState(state);
	const consoleShown = conOpen && consoleUseful;
	const consoleNode =
		chatId !== null
			? (props.renderConsole ?? renderConsolePane)({
					chatId,
					machine,
					state,
					mode,
					run: chat.run,
					phone,
					takeOver,
					handBack,
					stop: () => {
						chat.notify("Stopped by you.");
						void stopChat(chatId);
					},
					close: () => changeConsole(false),
				})
			: null;

	const placeholder = chat.messages.length
		? "Reply, or give the next instruction"
		: "Describe what the Assistant should do";

	// On a compact frame the rail is the root screen: it shows alone on the list, and not at all on a chat, a pane or the console.
	const rail = (
		<ChatRail
			chats={chats}
			activeId={chatId}
			slot={watch.slot}
			slim={slim}
			now={now}
			monthMicros={monthMicros}
			warnMonthUsd={settings.warnMonthUsd}
			pane={pane}
			hidden={compact && !props.list}
			onOpen={(id) => {
				clearPane();
				setRailSheet(false);
				open(id);
			}}
			onNew={() => {
				clearPane();
				setRailSheet(false);
				making.current = null;
				open(null);
			}}
			loaded={watch.ready}
			listError={watch.listError}
			onRetry={announceChatsChanged}
			onDelete={remove}
			onExport={exportChat}
			onPane={(name) => {
				setRailSheet(false);
				changePane(pane === name ? null : name);
			}}
		/>
	);

	return (
		<div
			ref={root}
			className={`asst is-${props.mode}${phone ? " is-phone" : ""}${railSheet ? " rail-sheet" : ""}${conOpen && phone ? " con-sheet" : ""}`}
			data-native={native ? (compact ? "compact" : "wide") : undefined}
			data-host={host?.kind}
		>
			{inSidebar
				? sidebarSlot
					? createPortal(rail, sidebarSlot)
					: null
				: rail}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the scrim only closes the sheet; Escape does the same */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: see above */}
			<div className="asst-scrim" onClick={() => setRailSheet(false)} />
			<section className="asst-main" hidden={compact && props.list}>
				<ChatHeader
					title={title}
					chat={chat.chat}
					state={state}
					costMicros={costMicros}
					live={state === "running"}
					warnChatUsd={settings.warnChatUsd}
					machine={machine}
					canConsole={!(compact && chatId === null) && consoleUseful}
					conOpen={consoleShown}
					hideRail={native}
					onBack={windowBack && !pane ? host.back : undefined}
					onRail={() => {
						if (phone) setRailSheet((value) => !value);
						else setRailChoice(slim ? "full" : "slim");
					}}
					mode={mode}
					onTakeOver={() => void takeOver()}
					onHandBack={() => void handBack()}
					onStop={() => {
						if (!chatId) return;
						chat.notify("Stopped by you.");
						void stopChat(chatId);
					}}
					onConsole={() => changeConsole(!conOpen)}
					onRevokeWeb={revokeWeb}
					onRevoke={(name) => {
						if (!chatId) return;
						chat.notify(`Allow for this chat on ${name} taken back.`);
						void run(
							() => api.revokeGrant({ chatId, machine: name }),
							"The grant could not be taken back.",
						);
					}}
				/>
				<Banners
					banners={banners}
					running={state === "running" || state === "paused"}
					continueSteps={config.continueSteps}
					onContinue={() => {
						if (!chatId) return;
						void run(
							() => api.continueRun(chatId),
							"The run could not continue.",
						);
					}}
					onStop={() => chatId && void stopChat(chatId)}
					onDismiss={(key) => setDismissed((set) => new Set(set).add(key))}
					onOpenSettings={() => changePane("settings")}
				/>
				<AppAccessBanner chatId={chatId} />
				{notice ? (
					<div className="asst-bn is-warn" role="alert">
						<Icon name="alert-circle" />
						<div className="asst-bn-t">{notice}</div>
						<div className="asst-bn-a">
							<button
								type="button"
								className="asst-ib"
								aria-label="Dismiss"
								onClick={() => setNoticeText(null)}
							>
								<Icon name="x" />
							</button>
						</div>
					</div>
				) : null}
				{noKey ? (
					<div className="asst-bn is-warn" role="status">
						<Icon name="key" />
						<div className="asst-bn-t">
							<b>No Anthropic API key is set.</b>
							The Assistant cannot answer until you add one.
						</div>
						<div className="asst-bn-a">
							<Button
								size="sm"
								onClick={() => {
									changePane("settings");
									focusKeyField();
								}}
							>
								Add a key
							</Button>
						</div>
					</div>
				) : null}
				{chat.error && !chat.loading ? (
					<div className="asst-bn is-bad" role="alert">
						<Icon name="alert-triangle" />
						<div className="asst-bn-t">{chat.error.message}</div>
					</div>
				) : null}
				{chat.streamError && !lastFailure(chat.messages) ? (
					<div className="asst-bn is-bad" role="alert">
						<Icon name="alert-triangle" />
						<div className="asst-bn-t">
							{describeSendError(chat.streamError)}
						</div>
					</div>
				) : null}
				<Thread
					chatId={chatId}
					messages={chat.messages}
					notices={chat.notices}
					state={state}
					streaming={streaming}
					pending={pending}
					access={access}
					shotUrl={(id) => api.shotUrl(id)}
					loading={chat.loading}
					onSuggest={(prompt) => setText(prompt)}
					onAnswer={answer}
					level={level}
					noKey={noKey}
					jobs={chat.run.jobs}
				/>
				{!auto && usesScreen && !conOpen && machine !== null ? (
					<div className="asst-strip">
						<Icon name="monitor" />
						<span>Uses the screen of {machine}</span>
						<Button size="sm" onClick={() => changeConsole(true)}>
							Show
						</Button>
					</div>
				) : null}
				<Composer
					ring={
						used === null ? null : (
							<ContextRing
								key={chatId}
								used={used}
								model={model}
								costMicros={costMicros}
								phone={phone}
							/>
						)
					}
					value={text}
					onChange={write}
					block={block}
					phone={phone}
					model={model}
					level={level}
					files={files}
					sending={sending}
					placeholder={placeholder}
					onSend={() => void send()}
					onModel={setModel}
					onLevel={setLevel}
					noKey={noKey}
					webGranted={chat.chat?.webGranted ?? false}
					onRevokeWeb={revokeWeb}
					onOpenOwner={(id) => open(id)}
					onStopOwner={(id) => void stopChat(id)}
				/>
				{pane ? (
					<div className="asst-pn">
						<div className="asst-pn-h">
							<button
								type="button"
								className="asst-ib"
								aria-label={
									windowBack ? "Back to the list" : "Back to the chat"
								}
								title={windowBack ? "Back to the list" : "Back to the chat"}
								onClick={windowBack ? host.back : () => changePane(null)}
							>
								<Icon name="arrow-left" />
							</button>
							<b>{PANE_TITLES[pane]}</b>
						</div>
						<div className="asst-pn-b scroll-thin">
							{props.renderPane?.({
								name: pane,
								close: () => changePane(null),
								newChat: () => {
									clearPane();
									setRailSheet(false);
									making.current = null;
									open(null);
								},
								openChat: (id) => {
									clearPane();
									open(id);
								},
							}) ?? (
								<div className="asst-pn-ph">
									<Icon name="info" size="xl" />
									<p>
										The {PANE_TITLES[pane].toLowerCase()} pane is not loaded.
									</p>
								</div>
							)}
						</div>
					</div>
				) : null}
			</section>
			{consoleShown ? (
				<aside className="asst-cn" aria-label="Console">
					{consoleNode ?? (
						<div className="asst-cn-ph">
							<Icon name="monitor" size="xl" />
							<b>
								{machine && chatId
									? "The console pane is not loaded"
									: "No machine in this chat"}
							</b>
							<span>
								{machine
									? machine
									: "When the Assistant works inside a machine, its screen appears here."}
							</span>
						</div>
					)}
					{phone ? (
						<button
							type="button"
							className="asst-ib asst-cn-x"
							aria-label="Close the console"
							onClick={() => changeConsole(false)}
						>
							<Glyph name="panel-right" />
						</button>
					) : null}
				</aside>
			) : null}
		</div>
	);
}

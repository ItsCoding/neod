import type {
	AssistantApproval,
	AssistantChat,
	AssistantMessage,
	AssistantModel,
	AssistantSettings,
	AssistantWatchEvent,
	AutonomyLevel,
	ChatState,
	RunState,
} from "@neo/shared";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import type {
	ApproveInput,
	AssistantApi,
	AssistantConfig,
	ChatDetail,
	UploadResult,
	WatchHandlers,
} from "./api";
import type { Filed } from "./attach";

// An in-memory stand-in for the Assistant server, speaking the REAL protocol (apps/server/src/assistant, INT2): the `AssistantApi`
// (chats, settings, approvals, watch, uploads) and a chat transport that plays a scripted run as the stream chunks the server sends.
// A call that needs the owner is a tool part `input-available` in the stream, a `data-approval` part, and the watch's `approval`
// event with the exact input and the machine; the owner answers with the `approve` mutation and the watch says `approval-closed`.
// Nothing here uses the AI SDK's own approval chunks, because the server does not. Stored tool parts carry an `outcome`, stored
// `data-step` parts stay in the thread, `chats.get` answers with `approvals` and `machine`, a delete is `chat-removed`, a
// refused send is an error with the response body in its message, as the SDK's transport throws it.
// It keeps the server's rules that the page relies on: one run in the whole process, a waiting run keeps the slot, a new run is
// refused while one is stopping, a deleted chat that owns the slot is refused, "Allow for this chat" only for a control call on a
// machine. For tests of the page and for the demo harness (`demo.html`). Not shipped to users: nothing imports it from the app.

export type FakeCall = { name: string; input: unknown };

const NOW = Date.now();
const MIN = 60_000;

type Waiter = (decision: "allow" | "deny" | "stop", grant: boolean) => void;

export type FakeOptions = {
	/** Milliseconds per scripted beat. 0 plays the whole run as fast as the event loop allows (tests). */
	beat?: number;
	settings?: Partial<AssistantSettings>;
};

const seedChat = (
	id: string,
	title: string,
	patch: Partial<AssistantChat> = {},
): AssistantChat => ({
	id,
	title,
	model: "claude-sonnet-5-6",
	level: "normal",
	state: "idle",
	costMicros: 0,
	needsYou: false,
	grantedMachines: [],
	webGranted: false,
	createdAt: NOW - 60 * MIN,
	updatedAt: NOW,
	...patch,
});

export class FakeAssistantServer implements AssistantApi {
	chatRows = new Map<string, AssistantChat>();
	messages = new Map<string, AssistantMessage[]>();
	settingsValue: AssistantSettings;
	month = 62_400_000;
	calls: FakeCall[] = [];
	beat: number;
	/** The chat that holds the one run slot, and the state of its run. */
	slot: { owner: string | null; state: ChatState } = {
		owner: null,
		state: "idle",
	};
	/** Whether an API key is set (`assistant.config`). Without one a send is refused with 412 `no_key`. */
	keySet = true;
	/** The next send is refused with this status and error code, as the send route does. */
	refuseNext: { status: number; code: string; message: string } | null = null;
	/** The open approvals, by approval id (= the tool call id). */
	pending = new Map<string, AssistantApproval>();
	/** The machine each running run drives. */
	machines = new Map<string, string>();
	private watchers = new Set<WatchHandlers>();
	private watchDown = false;
	private waiters = new Map<string, Waiter>();
	private seq = 0;
	private synthetic = new Set<string>();
	private resumeWake: (() => void) | null = null;
	/** Set to make the next call of that name fail. */
	failNext = new Map<string, Error>();

	constructor(options: FakeOptions = {}) {
		this.beat = options.beat ?? 0;
		this.settingsValue = {
			defaultModel: "claude-sonnet-5-6",
			defaultLevel: "normal",
			warnChatUsd: 5,
			warnMonthUsd: 100,
			maxSteps: 150,
			houseRules: "",
			...options.settings,
		};
		this.seed();
	}

	private record(name: string, input?: unknown) {
		this.calls.push({ name, input });
		const failure = this.failNext.get(name);
		if (failure) {
			this.failNext.delete(name);
			throw failure;
		}
	}

	private id(prefix: string) {
		this.seq += 1;
		return `${prefix}-${this.seq}`;
	}

	private seed() {
		const add = (chat: AssistantChat, rows: AssistantMessage["content"][]) => {
			this.chatRows.set(chat.id, chat);
			this.messages.set(
				chat.id,
				rows.map((content, i) => ({
					id: `${chat.id}-m${i}`,
					chatId: chat.id,
					parentId: i === 0 ? null : `${chat.id}-m${i - 1}`,
					role: i % 2 === 0 ? "user" : "assistant",
					content,
					status: "complete",
					runId: null,
					createdAt: NOW - 50 * MIN + i * MIN,
				})),
			);
		};
		this.chatRows.set("c1", seedChat("c1", "Install Debian 13 on web01"));
		this.messages.set("c1", []);
		add(
			seedChat("c2", "Win11 setup (TPM)", {
				state: "interrupted",
				needsYou: true,
				costMicros: 410_000,
				updatedAt: NOW - 2 * MIN,
			}),
			[
				[
					{
						type: "text",
						text: "Set up Windows 11 on win11-test. The installer says it needs TPM 2.0.",
					},
				],
				[
					{
						type: "text",
						text: "I will look at the machine's hardware first.",
					},
					{
						type: "tool-machine_get",
						toolCallId: "t1",
						state: "output-available",
						outcome: "ran",
						input: { machine: "win11-test" },
						output: {
							text: "firmware: uefi (secure boot on)\ntpm: none\nstate: running",
						},
					},
					{
						type: "text",
						text: "Setup stops at the hardware check because win11-test has no virtual TPM. Adding one needs the machine powered off.",
					},
					{
						// Stop came while it waited: the stored part keeps the input and says what became of the call.
						type: "tool-machine_hardware_set",
						toolCallId: "t2",
						state: "output-available",
						outcome: "stopped",
						input: { machine: "win11-test", tpm: "2.0" },
						output: {
							text: "[stopped by the owner before it finished]",
							stopped: true,
						},
					},
				],
			],
		);
		add(
			seedChat("c3", "Why is tracker slow?", {
				state: "idle",
				costMicros: 370_000,
				updatedAt: NOW - 60 * MIN,
			}),
			[
				[{ type: "text", text: "Why is tracker slow?" }],
				[
					{
						type: "tool-stack_logs",
						toolCallId: "t3",
						state: "output-available",
						outcome: "ran",
						input: { stack: "tracker", lines: 200 },
						output: {
							text: "tracker  | WARN  TRACKER_TOKEN is empty, starting without a cache\ntracker  | ERROR exit code 1\ntracker  | INFO  restarting in 4 s",
						},
					},
					{
						type: "text",
						text: "tracker crash-loops about every four minutes: `TRACKER_TOKEN` is empty, the process exits with code 1, and every start spends about 40 s at full CPU.\n\nSet `TRACKER_TOKEN` in the stack's Environment tab and redeploy, and the loop stops. I did not change anything.",
					},
				],
			],
		);
		add(
			seedChat("c4", "Snapshot all VMs", {
				costMicros: 120_000,
				updatedAt: NOW - 1500 * MIN,
				createdAt: NOW - 1600 * MIN,
			}),
			[
				[{ type: "text", text: "Snapshot all VMs" }],
				[
					{
						type: "tool-snapshot_create",
						toolCallId: "t4",
						state: "output-available",
						outcome: "ran",
						input: { machine: "dev-debian-01", name: "2026-11-19" },
						output: { text: "ok" },
					},
					{
						type: "text",
						text: "The machine has a snapshot named `2026-11-19`.",
					},
				],
			],
		);
	}

	// ---- the api -------------------------------------------------------------------------------------------------

	chats = {
		list: async () => {
			this.record("chats.list");
			return [...this.chatRows.values()].sort(
				(a, b) => b.updatedAt - a.updatedAt,
			);
		},
		/** Opening a chat is seeing it: "needs you" clears unless an approval is still waited for (as the server does). */
		get: async (id: string): Promise<ChatDetail> => {
			this.record("chats.get", id);
			const chat = this.chatRows.get(id);
			if (!chat) throw new Error("There is no such chat.");
			if (chat.needsYou && !this.waitingOn(id)) {
				const seen = { ...chat, needsYou: false };
				this.chatRows.set(id, seen);
				this.emit({ type: "chat", chat: seen });
			}
			return this.detailOf(id);
		},
		/** The same answer for an export, without seeing the chat: nothing changes, nobody is told. */
		export: async (id: string): Promise<ChatDetail> => {
			this.record("chats.export", id);
			if (!this.chatRows.has(id)) throw new Error("There is no such chat.");
			return this.detailOf(id);
		},
		create: async (input?: {
			model?: AssistantModel;
			level?: AutonomyLevel;
		}) => {
			this.record("chats.create", input);
			const chat = seedChat(this.id("chat"), "New chat", {
				model: input?.model ?? this.settingsValue.defaultModel,
				level: input?.level ?? this.settingsValue.defaultLevel,
				createdAt: NOW,
				updatedAt: NOW,
			});
			this.chatRows.set(chat.id, chat);
			this.messages.set(chat.id, []);
			this.emit({ type: "chat", chat });
			return chat;
		},
		remove: async (id: string) => {
			this.record("chats.remove", id);
			if (this.slot.owner === id) {
				throw new Error(
					"A chat with a run cannot be deleted. Stop the run first.",
				);
			}
			this.chatRows.delete(id);
			this.messages.delete(id);
			this.emit({ type: "chat-removed", chatId: id });
		},
		setModel: async (id: string, model: AssistantModel) =>
			this.patchChat("chats.setModel", id, { model }),
		setLevel: async (id: string, level: AutonomyLevel) =>
			this.patchChat("chats.setLevel", id, { level }),
	};
	private patchChat(name: string, id: string, patch: Partial<AssistantChat>) {
		this.record(name, { id, ...patch });
		const chat = this.chatRows.get(id);
		if (!chat) throw new Error("There is no such chat.");
		const next = { ...chat, ...patch };
		this.chatRows.set(id, next);
		this.emit({ type: "chat", chat: next });
		return next;
	}

	async stop(chatId: string) {
		this.record("stop", chatId);
		if (this.slot.owner !== chatId) return;
		this.setRunState(chatId, "stopping");
		for (const w of this.waiters.values()) w("stop", false);
		this.resumeWake?.();
		// A run the demo made up has no stream to end it.
		if (this.synthetic.delete(chatId)) this.finishRun(chatId, "done");
	}

	async pause(chatId: string) {
		this.record("pause", chatId);
		if (this.slot.owner === chatId && this.slot.state === "running") {
			this.setRunState(chatId, "paused");
		}
	}

	async resume(chatId: string) {
		this.record("resume", chatId);
		if (this.slot.owner === chatId && this.slot.state === "paused") {
			this.setRunState(chatId, "running");
			this.resumeWake?.();
		}
	}

	async continueRun(chatId: string) {
		this.record("continueRun", chatId);
		if (!this.claim(chatId)) throw new Error("The Assistant is busy.");
		this.setRunState(chatId, "running");
		this.append(chatId, "assistant", [
			{
				type: "text",
				text: "I continue from where the step limit stopped me.",
			},
		]);
		await this.wait(this.beat);
		this.finishRun(chatId, "done");
	}

	/** The `assistant.approve` mutation. "Allow for this chat" is for an allowed control call on a machine; the server refuses any other. */
	async approve(input: ApproveInput) {
		this.record("approve", input);
		const open = this.pending.get(input.approvalId);
		const waiter = this.waiters.get(input.approvalId);
		if (!open || open.chatId !== input.chatId || !waiter) {
			throw new Error("Nothing waits for that answer.");
		}
		if (input.grantMachine) {
			if (
				input.decision !== "allow" ||
				open.risk !== "control" ||
				!open.machine
			) {
				throw new Error(
					"Allow for this chat is only for a control call on a machine.",
				);
			}
			const chat = this.chatRows.get(input.chatId);
			if (chat && !chat.grantedMachines.includes(open.machine)) {
				const next = {
					...chat,
					grantedMachines: [...chat.grantedMachines, open.machine],
				};
				this.chatRows.set(chat.id, next);
				this.emit({ type: "chat", chat: next });
			}
		}
		if (input.grantWeb) {
			const chat = this.chatRows.get(input.chatId);
			if (
				input.decision !== "allow" ||
				open.risk !== "web" ||
				chat?.level !== "normal"
			) {
				throw new Error(
					"Web access cannot be allowed for the whole conversation here.",
				);
			}
			const next = { ...chat, webGranted: true };
			this.chatRows.set(chat.id, next);
			this.emit({ type: "chat", chat: next });
		}
		waiter(input.decision, input.grantMachine === true);
	}

	async revokeWeb(input: { chatId: string }) {
		this.record("revokeWeb", input);
		const chat = this.chatRows.get(input.chatId);
		if (!chat) return;
		const next = { ...chat, webGranted: false };
		this.chatRows.set(chat.id, next);
		this.emit({ type: "chat", chat: next });
	}

	async revokeGrant(input: { chatId: string; machine: string }) {
		this.record("revokeGrant", input);
		const chat = this.chatRows.get(input.chatId);
		if (!chat) return;
		const next = {
			...chat,
			grantedMachines: chat.grantedMachines.filter((m) => m !== input.machine),
		};
		this.chatRows.set(chat.id, next);
		this.emit({ type: "chat", chat: next });
	}

	/** The watch stream fails (a signed-out session, a lost connection): every watcher's `onError`. */
	failWatch(error: unknown) {
		for (const watcher of this.watchers) watcher.onError?.(error);
	}

	/** The stream is down: events that happen now reach no watcher (they are lost, as on a dropped socket) until `reconnectWatch`. */
	dropWatch() {
		this.watchDown = true;
	}

	/**
	 * The watch stream starts again after a reconnect: `onStarted`, then the same replay a late watcher gets (slot,
	 * machine, open cards; not the chats and not what closed while the stream was down).
	 */
	reconnectWatch() {
		this.watchDown = false;
		for (const watcher of this.watchers) {
			watcher.onStarted?.();
			this.replay(watcher);
		}
	}

	/** The replay of the server's `watch`: the slot first, then the machine and one `approval` per open card. */
	private replay(handlers: WatchHandlers) {
		handlers.onEvent({
			type: "slot",
			owner: this.slot.owner,
			state: this.slot.state,
		});
		for (const [chatId, machine] of this.machines) {
			handlers.onEvent({ type: "machine", chatId, machine });
		}
		for (const approval of this.pending.values()) {
			handlers.onEvent({ type: "approval", ...approval });
		}
	}

	/** A late watcher gets the replay first, then every change. */
	watch(handlers: WatchHandlers) {
		this.watchers.add(handlers);
		handlers.onStarted?.();
		this.replay(handlers);
		return () => {
			this.watchers.delete(handlers);
		};
	}

	async settings() {
		this.record("settings");
		return this.settingsValue;
	}

	async config(): Promise<AssistantConfig> {
		this.record("config");
		return {
			maxSteps: this.settingsValue.maxSteps,
			continueSteps: 30,
			attachments: {
				perMessage: 5,
				imageBytes: 2 * 1024 * 1024,
				fileBytes: 10 * 1024 * 1024,
			},
			keySet: this.keySet,
		};
	}

	async monthMicros() {
		return this.month;
	}

	async upload(
		chatId: string,
		file: Blob,
		name: string,
	): Promise<UploadResult> {
		this.record("upload", { chatId, name, size: file.size });
		if (name.startsWith("refuse")) {
			return { ok: false, problem: "That kind of file is not taken." };
		}
		const kind: Filed["kind"] = file.type === "image/png" ? "png" : "text";
		return {
			ok: true,
			file: { id: this.id("file"), name, kind, bytes: file.size },
		};
	}

	async removeAttachment(id: string) {
		this.record("removeAttachment", id);
	}

	shotUrl(shotId: string) {
		return shotId.startsWith("fake-shot-") ? fakeShot(shotId) : undefined;
	}

	// ---- the server's side ---------------------------------------------------------------------------------------

	emit(event: AssistantWatchEvent) {
		if (this.watchDown) return;
		for (const watcher of this.watchers) watcher.onEvent(event);
	}

	/** Claims the one slot for a chat. False when another chat holds it, or this one is already answering. */
	claim(chatId: string): boolean {
		if (this.slot.owner !== null) return false;
		this.slot = { owner: chatId, state: "running" };
		return true;
	}

	setRunState(chatId: string, state: RunState) {
		const chat = this.chatRows.get(chatId);
		if (!chat) return;
		const next = {
			...chat,
			state,
			needsYou: state === "waiting",
			updatedAt: chat.updatedAt + 1,
		};
		this.chatRows.set(chatId, next);
		this.slot = { owner: chatId, state };
		this.emit({ type: "slot", owner: chatId, state });
		this.emit({ type: "chat", chat: next });
	}

	/** An approval is still waited for in this chat. */
	waitingOn(chatId: string): boolean {
		return [...this.pending.values()].some((a) => a.chatId === chatId);
	}

	/** What `chats.get` and `chats.export` answer. */
	detailOf(id: string): ChatDetail {
		const chat = this.chatRows.get(id);
		if (!chat) throw new Error("There is no such chat.");
		return {
			chat,
			messages: [...(this.messages.get(id) ?? [])],
			approvals: [...this.pending.values()].filter((a) => a.chatId === id),
			machine: this.machines.get(id) ?? null,
			context: null,
		};
	}

	/** The run chose a machine (`machine_use` or a console action): every watcher is told, and `chats.get` says it after a reload. */
	setMachine(chatId: string, machine: string | null) {
		if (machine === null) this.machines.delete(chatId);
		else this.machines.set(chatId, machine);
		this.emit({ type: "machine", chatId, machine });
	}

	finishRun(chatId: string, state: "done" | "failed" | "interrupted") {
		const chat = this.chatRows.get(chatId);
		if (!chat) return;
		if (this.machines.has(chatId)) this.setMachine(chatId, null);
		// A card still open when the run ends is closed (the run's end closes it).
		for (const open of [...this.pending.values()]) {
			if (open.chatId === chatId) this.closeApproval(open, "ended");
		}
		const next = {
			...chat,
			state: state as ChatState,
			needsYou: state !== "done",
		};
		this.chatRows.set(chatId, next);
		this.slot = { owner: null, state: "idle" };
		this.emit({ type: "slot", owner: null, state: "idle" });
		this.emit({ type: "chat", chat: next });
	}

	addCost(chatId: string, micros: number) {
		const chat = this.chatRows.get(chatId);
		if (!chat) return;
		this.month += micros;
		const next = { ...chat, costMicros: chat.costMicros + micros };
		this.chatRows.set(chatId, next);
		this.emit({
			type: "cost",
			chatId,
			costMicros: next.costMicros,
			monthMicros: this.month,
		});
	}

	append(
		chatId: string,
		role: AssistantMessage["role"],
		content: AssistantMessage["content"],
	): AssistantMessage {
		const list = this.messages.get(chatId) ?? [];
		const message: AssistantMessage = {
			id: this.id("msg"),
			chatId,
			parentId: list.at(-1)?.id ?? null,
			role,
			content,
			status: "complete",
			runId: null,
			createdAt: NOW + this.seq * 1000,
		};
		this.messages.set(chatId, [...list, message]);
		return message;
	}

	/** Opens a card: the watch's `approval` event with the exact input, and the run is `waiting`. Resolves with the answer, or "stop". */
	ask(
		approval: AssistantApproval,
	): Promise<{ decision: "allow" | "deny" | "stop"; grant: boolean }> {
		return new Promise((resolve) => {
			this.pending.set(approval.approvalId, approval);
			this.waiters.set(approval.approvalId, (decision, grant) => {
				this.waiters.delete(approval.approvalId);
				this.closeApproval(
					approval,
					decision === "allow"
						? "allow"
						: decision === "deny"
							? "deny"
							: "ended",
				);
				resolve({ decision, grant });
			});
			this.setRunState(approval.chatId, "waiting");
			this.emit({ type: "approval", ...approval });
		});
	}

	/** The card closes for every watcher: answered here or in another tab, or ended by Stop or the end of the run. */
	closeApproval(
		approval: AssistantApproval,
		answer: "allow" | "deny" | "ended",
	) {
		if (!this.pending.delete(approval.approvalId)) return;
		this.waiters.delete(approval.approvalId);
		this.emit({
			type: "approval-closed",
			chatId: approval.chatId,
			approvalId: approval.approvalId,
			answer,
		});
	}

	/** Holds the run while the owner has paused it. */
	async whilePaused(chatId: string) {
		while (this.slot.owner === chatId && this.slot.state === "paused") {
			await new Promise<void>((resolve) => {
				this.resumeWake = resolve;
			});
		}
	}

	wait(ms: number, signal?: AbortSignal): Promise<void> {
		if (ms <= 0) return Promise.resolve();
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			signal?.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
		});
	}

	// ---- states the demo harness shows ---------------------------------------------------------------------------

	demo = {
		/** Another chat is working: the composer of every other chat is busy. */
		busy: () => {
			this.claim("c3");
			this.synthetic.add("c3");
			this.setRunState("c3", "running");
		},
		freeSlot: () => {
			if (this.slot.owner) this.finishRun(this.slot.owner, "done");
		},
		/**
		 * A run of `chatId` that waits for the owner with no stream in this page (another tab started it): the slot is its, the run is
		 * `waiting`, the card is open. A page that opens the chat afterwards draws it from `chats.get`.
		 */
		waitingApproval: (
			chatId: string,
			approval: Partial<AssistantApproval> = {},
		) => {
			this.claim(chatId);
			this.synthetic.add(chatId);
			void this.ask({
				chatId,
				approvalId: "wait-1",
				tool: "host_shell",
				summary: "Run a command on the host?",
				risk: "shell",
				input: { command: "systemctl restart libvirtd" },
				...approval,
			});
		},
		machine: (chatId: string, machine: string | null) =>
			this.setMachine(chatId, machine),
		cost: (chatId: string, micros: number) => {
			const chat = this.chatRows.get(chatId);
			if (chat) this.addCost(chatId, micros - chat.costMicros);
		},
		month: (micros: number) => {
			this.month = micros;
			this.emit({
				type: "cost",
				chatId: "c3",
				costMicros: this.chatRows.get("c3")?.costMicros ?? 0,
				monthMicros: micros,
			});
		},
		stepLimit: (chatId: string) => {
			this.append(chatId, "assistant", [
				{ type: "text", text: "I stopped at the step limit." },
				{ type: "data-step-limit", data: { steps: 150, limit: 150 } },
			]);
			const chat = this.chatRows.get(chatId);
			if (chat) {
				const next = { ...chat, state: "failed" as ChatState, needsYou: true };
				this.chatRows.set(chatId, next);
				this.emit({ type: "chat", chat: next });
			}
		},
	};
}

/** A fake screenshot of an installer page as an SVG data address, so the demo needs no image files. */
export function fakeShot(shotId: string): string {
	const n = Number(shotId.replace("fake-shot-", "")) || 1;
	const pages = [
		"Select a language",
		"Configure the keyboard",
		"Configure the network",
		"Partition disks",
	];
	const title = pages[(n - 1) % pages.length] ?? "Installer";
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><rect width="1280" height="720" fill="#1d2330"/><rect x="0" y="0" width="1280" height="44" fill="#2b3345"/><text x="24" y="29" font-family="monospace" font-size="20" fill="#c9d1e3">Debian GNU/Linux installer - ${title}</text><text x="80" y="150" font-family="monospace" font-size="30" fill="#ffffff">${title}</text><rect x="80" y="200" width="520" height="40" fill="#3a4660"/><text x="100" y="228" font-family="monospace" font-size="22" fill="#ffffff">English</text><text x="100" y="278" font-family="monospace" font-size="22" fill="#9aa5bd">German</text><text x="100" y="318" font-family="monospace" font-size="22" fill="#9aa5bd">French</text><rect x="1060" y="650" width="160" height="40" fill="#4a5a80"/><text x="1100" y="677" font-family="monospace" font-size="22" fill="#ffffff">Continue</text></svg>`;
	return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// ---- the stream -----------------------------------------------------------------------------------------------

type Chunk = UIMessageChunk;

/** What the transport's `body` may carry (the same fields the real route takes). */
type SendBody = { parentId?: string | null; attachments?: string[] };

/** The scripted chat stream. Sending text starts a run in the chat that plays: a few tool calls, steps, an approval, a host shell question, an answer. */
export class FakeAssistantTransport implements ChatTransport<UIMessage> {
	constructor(
		private readonly server: FakeAssistantServer,
		private readonly chatId: string,
	) {}

	async reconnectToStream(): Promise<ReadableStream<Chunk> | null> {
		return null;
	}

	async sendMessages(options: {
		messages: UIMessage[];
		abortSignal: AbortSignal | undefined;
		body?: object;
	}): Promise<ReadableStream<Chunk>> {
		const { server, chatId } = this;
		server.calls.push({
			name: "stream",
			input: { chatId, body: options.body },
		});
		const last = options.messages.at(-1);
		const text = (last?.parts ?? [])
			.flatMap((p) => (p.type === "text" ? [p.text] : []))
			.join("\n");
		// A refusal of the send route: nothing is stored or started, and the AI SDK's transport throws an error whose message is the
		// response body, verbatim.
		const refuse = (status: number, code: string, message: string): never => {
			const body = JSON.stringify({ error: { code, message } });
			throw Object.assign(new Error(body), {
				statusCode: status,
				responseBody: body,
			});
		};
		if (server.refuseNext) {
			const { status, code, message } = server.refuseNext;
			server.refuseNext = null;
			refuse(status, code, message);
		}
		if (!server.keySet) {
			refuse(
				412,
				"no_key",
				"No Anthropic API key is set. Add one in the Assistant settings.",
			);
		}
		if (!server.claim(chatId)) {
			if (server.slot.owner === chatId) {
				refuse(409, "chat_busy", "This chat is already answering.");
			}
			if (server.slot.state === "stopping") {
				refuse(
					409,
					"run_stopping",
					"A run is still stopping. Try again in a moment.",
				);
			}
			refuse(
				409,
				"slot_busy",
				"Another chat is running. Open it or stop it first.",
			);
		}
		const body = (options.body ?? {}) as SendBody;
		const files = (body.attachments ?? []).map((id) => ({
			type: "attachment",
			id,
			name: id,
			kind: "text",
			bytes: 1,
		}));
		server.append(chatId, "user", [{ type: "text", text }, ...files]);
		const chat = server.chatRows.get(chatId);
		if (chat && chat.title === "New chat") {
			const titled = {
				...chat,
				title: text.replace(/\s+/g, " ").slice(0, 42) || "Chat",
			};
			server.chatRows.set(chatId, titled);
			server.emit({ type: "chat", chat: titled });
		}
		const signal = options.abortSignal;
		return new ReadableStream<Chunk>({
			start: async (controller) => {
				const parts: AssistantMessagePart[] = [];
				const send = (chunk: Chunk) => {
					try {
						controller.enqueue(chunk);
					} catch {
						// the reader is gone
					}
				};
				try {
					await playRun({ server, chatId, send, parts, signal });
				} finally {
					if (parts.length > 0) server.append(chatId, "assistant", parts);
					const state = server.slot.state;
					server.finishRun(chatId, state === "stopping" ? "done" : "done");
					try {
						controller.close();
					} catch {
						// already closed
					}
				}
			},
		});
	}
}

type AssistantMessagePart = { type: string; [key: string]: unknown };

async function playRun(run: {
	server: FakeAssistantServer;
	chatId: string;
	send: (chunk: Chunk) => void;
	parts: AssistantMessagePart[];
	signal: AbortSignal | undefined;
}) {
	const { server, chatId, send, parts, signal } = run;
	const beat = () => server.wait(server.beat, signal);
	const stopped = () =>
		signal?.aborted === true || server.slot.state === "stopping";
	const state = (value: RunState) =>
		send({
			type: "data-run-state",
			data: { chatId, state: value },
		} as Chunk);
	const cost = (micros: number) => {
		server.addCost(chatId, micros);
		send({
			type: "data-cost",
			data: {
				chatId,
				costMicros: server.chatRows.get(chatId)?.costMicros ?? 0,
				monthMicros: server.month,
			},
		} as Chunk);
	};
	const say = (id: string, text: string) => {
		send({ type: "text-start", id });
		send({ type: "text-delta", id, delta: text });
		send({ type: "text-end", id });
		parts.push({ type: "text", text });
	};
	const tool = (
		toolCallId: string,
		name: string,
		input: unknown,
		text: string,
	) => {
		send({
			type: "tool-input-available",
			toolCallId,
			toolName: name,
			input,
		});
		send({ type: "tool-output-available", toolCallId, output: { text } });
		parts.push({
			type: `tool-${name}`,
			toolCallId,
			state: "output-available",
			outcome: "ran",
			input,
			output: { text },
		});
	};
	const step = (n: number, label: string, x: number, y: number) => {
		const data = {
			stepNo: n,
			machine: "web01",
			shotId: `fake-shot-${n}`,
			x,
			y,
			label,
		};
		// The machine is the run's: the watch says it, and `chats.get` after a reload.
		if (server.machines.get(chatId) !== "web01")
			server.setMachine(chatId, "web01");
		send({ type: "data-step", data } as Chunk);
		send({
			type: "data-console-action",
			data: { machine: "web01", kind: "click", x, y, label, at: n },
		} as Chunk);
		// `data-step` is stored in the step's message; `data-console-action` is not.
		parts.push({ type: "data-step", data });
	};
	/**
	 * A call that needs the owner, as the real server runs it: the tool part is `input-available` in the stream, a `data-approval`
	 * part says it waits, the watch's `approval` event carries the exact input and the machine, and the answer is the `approve`
	 * mutation. The final chunk carries the outcome in the output's flags; the stored part has `outcome`.
	 */
	const approval = async (
		toolCallId: string,
		name: string,
		input: unknown,
		summary: string,
		risk: AssistantApproval["risk"],
		machine: string | undefined,
		resultText: string,
	): Promise<boolean> => {
		send({
			type: "tool-input-available",
			toolCallId,
			toolName: name,
			input,
		});
		const dataApproval = (value: "pending" | "allowed" | "denied" | "ended") =>
			send({
				type: "data-approval",
				id: toolCallId,
				data: { chatId, approvalId: toolCallId, state: value },
			} as Chunk);
		dataApproval("pending");
		state("waiting");
		const answer = await server.ask({
			chatId,
			approvalId: toolCallId,
			tool: name,
			summary,
			risk,
			...(machine ? { machine } : {}),
			input,
		});
		const finish = (
			outcome: "ran" | "denied" | "stopped",
			text: string,
			flag: Record<string, true>,
		) => {
			send({
				type: "tool-output-available",
				toolCallId,
				output: { text, ...flag },
			});
			parts.push({
				type: `tool-${name}`,
				toolCallId,
				state: "output-available",
				outcome,
				input,
				output: { text, ...flag },
			});
		};
		if (answer.decision === "stop" || stopped()) {
			dataApproval("ended");
			finish("stopped", "[stopped by the owner before it finished]", {
				stopped: true,
			});
			return false;
		}
		server.setRunState(chatId, "running");
		state("running");
		if (answer.decision === "deny") {
			dataApproval("denied");
			finish("denied", "[the owner did not allow this call]", { denied: true });
			return false;
		}
		dataApproval("allowed");
		finish("ran", resultText, {});
		return true;
	};

	send({ type: "start" });
	state("running");
	send({ type: "start-step" });
	say(
		"t1",
		"I will create web01 and click through the Debian 13 installer. First I check that the host has room.",
	);
	cost(50_000);
	await beat();
	tool("c1", "host_status", {}, "8 cores, 9.1 GB RAM free, 2.1 TB free: fits");
	tool(
		"c2",
		"machine_create",
		{ name: "web01", vcpu: 2, ramMb: 4096, diskGb: 40 },
		"created web01",
	);
	cost(20_000);
	await beat();
	for (const [n, label, x, y] of [
		[1, "Language: English", 640, 262],
		[2, "Keyboard: German", 640, 346],
		[3, "Network: automatic (DHCP)", 640, 262],
	] as const) {
		await server.whilePaused(chatId);
		if (stopped()) return;
		step(n, label, x, y);
		cost(60_000);
		await beat();
	}
	say(
		"t2",
		"The installer asks where to write the system. I need your approval to write to the disk.",
	);
	if (
		// `computer` has no machine in its input: the event carries the run's active machine.
		!(await approval(
			"c3",
			"computer",
			{ action: "left_click", coordinate: [640, 262] },
			"Click at (640, 262) on web01 (Write the changes to disk)?",
			"control",
			"web01",
			"clicked",
		))
	) {
		if (!stopped())
			say("t3", "Understood, I did not write anything to the disk.");
		send({ type: "finish-step" });
		send({ type: "finish" });
		state("done");
		return;
	}
	step(4, "Partitioning: guided, whole disk", 640, 262);
	cost(70_000);
	await beat();
	say("t4", "web01 is installed. I want to confirm its address from the host.");
	if (
		await approval(
			"c4",
			"host_shell",
			{ command: "virsh domifaddr web01 --source agent" },
			"Run a command on the host: virsh domifaddr web01 --source agent",
			"shell",
			undefined,
			" Name     MAC address          Protocol     Address\n enp1s0     52:54:00:3a:91:7c    ipv4         192.168.1.57/24",
		)
	) {
		say("t5", "web01 is ready at 192.168.1.57.");
	}
	cost(30_000);
	send({ type: "finish-step" });
	send({ type: "finish" });
	state("done");
}

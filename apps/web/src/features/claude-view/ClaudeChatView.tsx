import "@/features/assistant/assistant.css";
import "./claude-view.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { useKeepMounted } from "@/lib/window";
import { ApprovalDock } from "./approvals/ApprovalDock";
import { ArmSwitch } from "./approvals/ArmSwitch";
import { ApprovalsContext, contextOf } from "./approvals/context";
import { useApprovals } from "./approvals/useApprovals";
import { ClaudeThread } from "./ClaudeThread";
import { Composer } from "./Composer";
import { opensScreen, parseComposerInput } from "./composer-input";
import { FullContext, type FullTarget } from "./full";
import { LaneView } from "./LaneView";
import { type LaneApi, LaneContext } from "./lane-context";
import { NeedsYouBanner, useDismissed } from "./NeedsYouBanner";
import { ScreenSheet } from "./ScreenSheet";
import { SendStrip } from "./SendStrip";
import { StatusLine } from "./StatusLine";
import { TeamStrip } from "./TeamStrip";
import { ThreadSearch } from "./ThreadSearch";
import { TodoStrip } from "./TodoStrip";
import { useClaudeSend } from "./useClaudeSend";
import { useClaudeView } from "./useClaudeView";

/**
 * The live thread of the Claude Code session in a terminal session, and the way to send into it (the composer, what became of each message). `active` is whether it is in front: the
 * subscription is open only then, and the thread starts again from a fresh snapshot when the view comes back.
 */
export function ClaudeChatView({
	terminalId,
	onShowTerminal,
	active = true,
	sessionName,
	unsentRef,
	computer,
}: {
	terminalId: string;
	onShowTerminal: () => void;
	active?: boolean;
	/** The name of the session, for the lines of the confirm dialog. */
	sessionName?: string;
	/** Set while a message is typed and not sent, or a file is uploading, for the screen that can take this view away. */
	unsentRef?: { current: boolean };
	/** The name of the saved server the session is on: what is said to be away is that computer, not "the machine". */
	computer?: string;
}) {
	const { state, error, historyError, loadOlder, loadingOlder, reconnecting } =
		useClaudeView(terminalId, active);
	const send = useClaudeSend(terminalId, state.status);
	const approvals = useApprovals(terminalId, active, sessionName);
	const [draft, setDraft] = useState("");
	// a file on its way to the box is not sent either
	const [uploading, setUploading] = useState(false);
	const unsent = draft.trim() !== "" || uploading;
	useKeepMounted(unsent);
	useEffect(() => {
		if (!unsentRef) return;
		unsentRef.current = unsent;
		return () => {
			unsentRef.current = false;
		};
	}, [unsent, unsentRef]);
	// the search in the thread: open or not, and the row it shows
	const [searching, setSearching] = useState(false);
	const [hitId, setHitId] = useState<string | null>(null);
	// the screen sheet: after a command that draws on the screen only, or opened by hand; Close shows whenever a panel is open
	const [screen, setScreen] = useState(false);
	// typed rows seen before they ended: only those open the sheet, so a thread that is opened again does not
	const waitingRows = useRef(new Set<string>());
	// another terminal session has its own screen
	// biome-ignore lint/correctness/useExhaustiveDependencies: the session is the trigger
	useEffect(() => {
		setScreen(false);
		setSearching(false);
		waitingRows.current.clear();
	}, [terminalId]);
	useEffect(() => {
		for (const row of state.sends) {
			if (row.source !== "tmux" || row.kind !== "command") continue;
			// a panel writes no transcript record while it is open, so such a row may also end "not confirmed"
			if (row.state === "ran" || row.state === "unconfirmed") {
				if (!waitingRows.current.delete(row.id)) continue;
				const parsed = parseComposerInput(row.preview);
				if (
					parsed.kind === "command" &&
					opensScreen(parsed.command, parsed.args)
				)
					setScreen(true);
			} else if (
				row.state === "queued" ||
				row.state === "offered" ||
				row.state === "held"
			) {
				waitingRows.current.add(row.id);
			} else {
				waitingRows.current.delete(row.id);
			}
		}
	}, [state.sends]);
	const requests = approvals.message?.requests;
	const answered = approvals.message?.answeredToolUses;
	const approvalsContext = useMemo(
		() => contextOf(requests ?? [], answered ?? [], Date.now()),
		[requests, answered],
	);
	const approvalPending = (requests ?? []).some(
		(view) => view.state === "pending" && Date.now() < view.deadline,
	);
	// the team, the tasks and what needs the owner
	const crew = state.crew;
	const needs = crew?.needs ?? [];
	const { dismissed, onDismiss } = useDismissed(terminalId);
	const waitingShown = needs.some(
		(need) =>
			need.kind === "waiting" && !dismissed.has(`${need.id}@${need.since}`),
	);
	const [openMember, setOpenMember] = useState<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the session is the trigger
	useEffect(() => setOpenMember(null), [terminalId, state.sessionId]);
	const agents = state.summary?.agents;
	const members = crew?.team?.members;
	const lanes = useMemo<LaneApi>(
		() => ({
			terminalId,
			sessionId: state.sessionId,
			active,
			agents: agents ?? {},
			members: members ?? [],
			Lane: LaneView,
		}),
		[terminalId, state.sessionId, active, agents, members],
	);
	const fullTarget = useMemo<FullTarget | null>(
		() => (state.sessionId ? { terminalId, sessionId: state.sessionId } : null),
		[terminalId, state.sessionId],
	);
	return (
		<FullContext.Provider value={fullTarget}>
			<LaneContext.Provider value={lanes}>
				<div className="cv-chat">
					<div className="cv-head">
						<StatusLine
							status={state.status}
							summary={state.summary}
							skipped={state.skipped}
							onShowTerminal={onShowTerminal}
							onShowScreen={() => setScreen(true)}
							onSearch={() => setSearching(true)}
							answerButton={!waitingShown}
							computer={computer}
						/>
						<NeedsYouBanner
							terminalId={terminalId}
							needs={needs}
							approvalPending={approvalPending}
							onShowTerminal={onShowTerminal}
							onShowAgent={setOpenMember}
							dismissed={dismissed}
							onDismiss={onDismiss}
						/>
						<TeamStrip crew={crew} open={openMember} onOpen={setOpenMember} />
						<TodoStrip crew={crew} summary={state.summary} />
					</div>
					{error ? <div className="cv-warn">{error}</div> : null}
					{reconnecting ? <div className="cv-cap">Reconnecting…</div> : null}
					{historyError ? <div className="cv-warn">{historyError}</div> : null}
					<ArmSwitch
						arm={approvals.message?.arm ?? null}
						permissionMode={state.summary?.permissionMode}
						onArm={(scope) => void approvals.arm(scope)}
						onDisarm={() => void approvals.disarm()}
					/>
					{approvals.error ? (
						<div className="cv-warn">{approvals.error}</div>
					) : null}
					{searching ? (
						<ThreadSearch
							state={state}
							onLoadOlder={loadOlder}
							onHit={setHitId}
							onClose={() => setSearching(false)}
						/>
					) : null}
					<ApprovalsContext.Provider value={approvalsContext}>
						<ClaudeThread
							hitId={searching ? hitId : null}
							state={state}
							onLoadOlder={() => void loadOlder()}
							loadingOlder={loadingOlder}
						/>
					</ApprovalsContext.Provider>
					<ApprovalDock approvals={approvals} onShowTerminal={onShowTerminal} />
					<SendStrip
						sends={state.sends}
						onCancel={(id) => void send.cancel(id)}
						onRetry={setDraft}
						onShowTerminal={onShowTerminal}
						computer={computer}
					/>
					{screen ? (
						<ScreenSheet
							sessionId={terminalId}
							onClose={() => setScreen(false)}
							onSwitchToTerminal={onShowTerminal}
						/>
					) : null}
					<Composer
						sessionId={terminalId}
						send={send}
						status={state.status}
						value={draft}
						onChange={setDraft}
						onUploading={setUploading}
					/>
				</div>
			</LaneContext.Provider>
		</FullContext.Provider>
	);
}

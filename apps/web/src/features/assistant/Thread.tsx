import type { AutonomyLevel, ChatState } from "@neo/shared";
import type { UIMessage } from "ai";
import { type ReactNode, useRef } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { RememberedCard, rememberedFact } from "@/features/memory/in-assistant";
import {
	AppAccessCard,
	type AppAsk,
	appAsksOf,
	appToolView,
} from "./AppAccessCard";
import { ApprovalCard } from "./ApprovalCard";
import { SentFiles } from "./Attachments";
import { type Filed, isKind } from "./attach";
import { CopyTurn } from "./CopyTurn";
import { failureNotice } from "./failure";
import { Markdown } from "./Markdown";
import { resultViewOf } from "./results/outcome";
import { CardResult } from "./results/ResultRow";
import { settleSteps } from "./run-view";
import { Sources, sourcesOf } from "./Sources";
import { StepCard } from "./StepCard";
import { type ApprovalAccess, WAIT_WORDS } from "./slot";
import { ToolRow } from "./ToolRow";
import { approvalView, toolView, WEB_GATE } from "./tools";
import { hasTurnMarkdown, turnMarkdown } from "./transcript";
import type { Notice } from "./useAssistantChat";
import type { PendingApproval } from "./watch";

type Part = UIMessage["parts"][number] & { [key: string]: unknown };

/** The files a stored user message names (its `attachment` parts). Every field is checked; a kind the page does not know is left out. */
export function attachmentsOf(parts: readonly object[]): Filed[] {
	const out: Filed[] = [];
	for (const part of parts as { type: string }[]) {
		if (part.type !== "attachment") continue;
		const { id, name, kind, bytes } = part as {
			id?: unknown;
			name?: unknown;
			kind?: unknown;
			bytes?: unknown;
		};
		if (
			typeof id === "string" &&
			typeof name === "string" &&
			typeof kind === "string" &&
			isKind(kind) &&
			typeof bytes === "number"
		) {
			out.push({ id, name, kind, bytes });
		}
	}
	return out;
}

const SUGGESTIONS: {
	icon: "cd" | "terminal" | "layers" | "activity";
	title: string;
	prompt: string;
}[] = [
	{
		icon: "cd",
		title: "Install an OS",
		prompt:
			"Create a machine web01 with 2 vCPUs, 4 GB RAM and a 40 GB disk and install Debian 13 server with SSH.",
	},
	{
		icon: "terminal",
		title: "Work in a machine",
		prompt: "Update all packages on dev-debian-01 and tell me what changed.",
	},
	{
		icon: "layers",
		title: "Manage neod",
		prompt: "Take a snapshot of every machine and name it before-update.",
	},
	{
		icon: "activity",
		title: "Diagnose",
		prompt: "Why does the nightly NAS backup take so long?",
	},
];

function Empty({
	onSuggest,
	noKey,
}: {
	onSuggest(prompt: string): void;
	noKey: boolean;
}) {
	return (
		<div className="asst-empty">
			<h2>What should the Assistant do?</h2>
			<p>
				It can click through an installer, work inside a running machine, manage
				neod itself, or look into a problem. Every change follows the autonomy
				level below.
			</p>
			{SUGGESTIONS.map((s) => (
				<button
					key={s.title}
					type="button"
					className="asst-sg"
					disabled={noKey}
					title={noKey ? "Add an Anthropic API key first" : undefined}
					onClick={() => onSuggest(s.prompt)}
				>
					<Icon name={s.icon} />
					<span>
						<b>{s.title}</b>
						{s.prompt}
					</span>
				</button>
			))}
		</div>
	);
}

const NO_JOBS: Readonly<Record<string, string>> = {};

/**
 * The thread: the stored and streaming messages at the full width of the column. The owner's messages sit in a quiet raised
 * block, the Assistant's are plain text; tool calls are compact rows; screenshots are step cards; questions are approval
 * cards. It stays at the bottom while an answer streams, unless the owner scrolled up.
 */
export function Thread({
	chatId,
	messages,
	notices,
	state,
	streaming,
	pending,
	access,
	shotUrl,
	loading,
	onSuggest,
	onAnswer,
	level,
	noKey = false,
	jobs = NO_JOBS,
}: {
	/** No API key is set: the starter tiles are off (the page's banner says why). */
	noKey?: boolean;
	/** The job each call that still waits for one has named, by the call's id. */
	jobs?: Readonly<Record<string, string>>;
	chatId: string | null;
	messages: UIMessage[];
	notices: Notice[];
	state: ChatState;
	streaming: boolean;
	/** The cards that wait for the owner now (the watch's approvals; after a reload, `chats.get`'s). */
	pending: readonly PendingApproval[];
	access: ApprovalAccess;
	shotUrl(id: string): string | undefined;
	loading: boolean;
	onSuggest(prompt: string): void;
	onAnswer(
		approvalId: string,
		decision: "allow" | "deny",
		grantMachine: boolean,
		grantWeb?: boolean,
	): Promise<void>;
	/** The chat's level: the web card offers "Allow for this conversation" in Normal only. */
	level?: AutonomyLevel;
}) {
	const { scrollRef, contentRef, isAtBottom, scrollToBottom } =
		useStickToBottom({ resize: "smooth", initial: "instant" });
	const last = messages.length - 1;
	// the calls under which the owner is asked whether the Assistant may use an app
	const appAsks = appAsksOf(messages);
	const rows: ReactNode[] = [];
	// A card is found by the call it is for: the approval id is the tool call's id. A call the owner was asked about keeps its card
	// (it says Ran, Denied, Stopped...) instead of turning into a row when it finishes.
	const pendingById = new Map(pending.map((item) => [item.approvalId, item]));
	const asked = useRef(new Set<string>());
	for (const id of pendingById.keys()) asked.current.add(id);
	const calls = new Set<string>();
	for (const message of messages) {
		for (const part of message.parts as Part[]) {
			const tool = toolView(part);
			if (tool) calls.add(tool.toolCallId);
		}
	}
	// A call that waits is not stored yet and, after a reload or in another tab, has no tool part: its card comes from the event alone.
	const orphans = pending.filter((item) => !calls.has(item.approvalId));
	const noticesAt = (at: number) =>
		notices
			.filter((n) => n.at === at)
			.map((n) => (
				<div
					key={`n${n.id}`}
					className={`asst-sys${n.kind === "warn" ? " is-warn" : ""}`}
				>
					<span>{n.text}</span>
				</div>
			));
	rows.push(...noticesAt(0));
	let leadAssistant = true;
	messages.forEach((message, index) => {
		if (message.role === "user") {
			const text = message.parts
				.flatMap((p) => (p.type === "text" ? [p.text] : []))
				.join("\n");
			rows.push(
				<div key={message.id} className="asst-msg asst-user">
					<div className="asst-cap">
						<b>You</b>
					</div>
					{text ? <div className="asst-ut">{text}</div> : null}
					{attachmentsOf(message.parts).length > 0 ? (
						<SentFiles files={attachmentsOf(message.parts)} />
					) : null}
				</div>,
			);
			leadAssistant = true;
		} else if (message.role === "assistant") {
			const parts = settleSteps(message.parts as Part[]);
			// The answer that is still streaming has no copy yet: it would copy a part of the answer. An answer with nothing to write has none either.
			const copyable =
				!(streaming && index === last) && hasTurnMarkdown(message);
			rows.push(
				<div key={message.id} className="asst-msg">
					{leadAssistant ? (
						<div className="asst-cap">
							<b>Assistant</b>
						</div>
					) : null}
					{parts.map((part, i) => (
						<PartView
							// biome-ignore lint/suspicious/noArrayIndexKey: parts have no id; their order is fixed
							key={i}
							part={part}
							animating={streaming && index === last && i === parts.length - 1}
							pendingById={pendingById}
							asked={asked.current}
							access={access}
							shotUrl={shotUrl}
							onAnswer={onAnswer}
							level={level}
							chatId={chatId}
							appAsks={appAsks}
							jobs={jobs}
						/>
					))}
					<Sources sources={sourcesOf(parts)} />
					{copyable ? (
						<CopyTurn
							getText={() => turnMarkdown(message, new Set(pendingById.keys()))}
						/>
					) : null}
				</div>,
			);
			leadAssistant = false;
		}
		rows.push(...noticesAt(index + 1));
	});
	if (orphans.length > 0) {
		rows.push(
			<div key="orphan-approvals" className="asst-msg">
				{leadAssistant ? (
					<div className="asst-cap">
						<b>Assistant</b>
					</div>
				) : null}
				{orphans.map((item) => {
					const card = approvalView(null, item, false, level);
					return card ? (
						<ApprovalCard
							key={item.approvalId}
							view={card}
							access={access}
							onAnswer={(decision, grant, grantWeb) =>
								onAnswer(card.approvalId, decision, grant, grantWeb)
							}
						/>
					) : null;
				})}
			</div>,
		);
	}

	const empty = messages.length === 0 && !loading;
	return (
		<div className="asst-body">
			<div className="asst-thread scroll-thin" ref={scrollRef}>
				<div className="asst-col" ref={contentRef} data-chat={chatId ?? "new"}>
					{loading ? (
						<div className="asst-none">Loading the chat</div>
					) : empty ? (
						<Empty onSuggest={onSuggest} noKey={noKey} />
					) : (
						rows
					)}
					<Working state={state} streaming={streaming} />
				</div>
			</div>
			{!isAtBottom ? (
				<div className="asst-jump">
					<Button
						size="sm"
						icon="arrow-down"
						onClick={() => void scrollToBottom()}
					>
						{state === "waiting" ? WAIT_WORDS.jump : "Latest"}
					</Button>
				</div>
			) : null}
		</div>
	);
}

function Working({
	state,
	streaming,
}: {
	state: ChatState;
	streaming: boolean;
}) {
	if (state === "paused") {
		return (
			<div className="asst-work">
				<span>Paused, you control the machine</span>
			</div>
		);
	}
	if (state === "stopping") {
		return (
			<div className="asst-work">
				<span>Stopping</span>
			</div>
		);
	}
	if (state === "running" || (streaming && state !== "waiting")) {
		return (
			<div className="asst-work" role="status">
				<i />
				<i />
				<i />
				<span>Working</span>
			</div>
		);
	}
	return null;
}

function PartView({
	part,
	animating,
	pendingById,
	asked,
	access,
	shotUrl,
	onAnswer,
	level,
	chatId,
	appAsks,
	jobs,
}: {
	part: Part;
	chatId: string | null;
	/** The job each waiting call has named, by the call's id. */
	jobs: Readonly<Record<string, string>>;
	appAsks: ReadonlyMap<string, AppAsk>;
	animating: boolean;
	pendingById: ReadonlyMap<string, PendingApproval>;
	asked: ReadonlySet<string>;
	access: ApprovalAccess;
	shotUrl(id: string): string | undefined;
	onAnswer(
		approvalId: string,
		decision: "allow" | "deny",
		grantMachine: boolean,
		grantWeb?: boolean,
	): Promise<void>;
	level?: AutonomyLevel;
}) {
	if (part.type === "text") {
		const text = (part as { text?: unknown }).text;
		return typeof text === "string" && text ? (
			<div className="asst-say">
				<Markdown animating={animating}>{text}</Markdown>
			</div>
		) : null;
	}
	if (part.type === "data-step") {
		const data = (part as { data?: unknown }).data as
			| {
					stepNo: number;
					machine: string;
					shotId: string | null;
					x: number | null;
					y: number | null;
					label: string;
			  }
			| undefined;
		if (!data || typeof data.stepNo !== "number") return null;
		return (
			<StepCard
				step={data}
				url={data.shotId ? shotUrl(data.shotId) : undefined}
			/>
		);
	}
	const failure = failureNotice(part);
	if (failure) {
		return (
			<div className="asst-fail" role="alert">
				<Icon name="alert-triangle" />
				<span>{failure}</span>
			</div>
		);
	}
	const tool = toolView(part);
	if (tool) {
		const approval = approvalView(
			tool,
			pendingById.get(tool.toolCallId),
			asked.has(tool.toolCallId),
			level,
		);
		if (approval) {
			// the web gate says on its card what came of it; its result is a sentence for the model
			const result = tool.name === WEB_GATE ? null : resultViewOf(tool);
			// an allowed call that still waits for its job is followed here as on a row
			const waitsFor =
				tool.state === "running" ? jobs[tool.toolCallId] : undefined;
			return (
				<ApprovalCard
					view={approval}
					access={access}
					result={
						result || waitsFor !== undefined ? (
							// the card of a host command shows the command itself
							<CardResult
								tool={tool}
								view={result}
								jobId={waitsFor}
								hideCommand={tool.name === "host_shell"}
							/>
						) : undefined
					}
					onAnswer={(decision, grant, grantWeb) =>
						onAnswer(approval.approvalId, decision, grant, grantWeb)
					}
				/>
			);
		}
		// "remember this": the fact itself, with a way back
		const fact =
			tool.name === "memory_remember" && tool.state === "ok"
				? rememberedFact(tool.output)
				: null;
		if (fact)
			return <RememberedCard id={fact} fallback={<ToolRow view={tool} />} />;
		const ask = appAsks.get(tool.toolCallId);
		return (
			<>
				<ToolRow view={appToolView(tool)} jobId={jobs[tool.toolCallId]} />
				{ask && chatId ? <AppAccessCard chatId={chatId} {...ask} /> : null}
			</>
		);
	}
	// Reasoning, files, the step-limit part (it is the banner's) and any other data part are not drawn in the thread.
	return null;
}

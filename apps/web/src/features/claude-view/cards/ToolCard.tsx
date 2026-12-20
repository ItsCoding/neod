import type { ToolCallItem } from "@neo/server";
import { Component, type ReactNode, useEffect, useState } from "react";
import { Icon } from "@/components/icons";
import { useApprovalsContext } from "../approvals/context";
import { useLaneApi } from "../lane-context";
import "@/features/assistant/assistant.css";
import "../claude-view.css";
import "./builtin";
import { ClaudeImages } from "./ClaudeImage";
import { GENERIC } from "./generic";
import { SavedOutput } from "./more";
import {
	type CardEnv,
	type CardProps,
	type CardSpec,
	cardFor,
} from "./registry";
import { sizeText } from "./size";

export type CardStatus = "running" | "no result" | "ok" | "failed";

/** `running` only while the session's turn is live: a call without a result in an old turn was cut off, not running. */
export function statusOf(item: ToolCallItem, live: boolean): CardStatus {
	if (!item.result) return live ? "running" : "no result";
	return item.result.isError ? "failed" : "ok";
}

const DECIDERS = ["mode", "rule", "classifier", "hook"];

function permissionChip(
	item: ToolCallItem,
	inNeo = false,
): { label: string; bad: boolean } | null {
	const permission = item.result?.permission;
	if (!permission) return null;
	// answered from neo's chat view: the hook is what decided, and neo knows it was its own answer
	if (inNeo && permission.source === "hook")
		return permission.decision === "reject"
			? { label: "denied in neod", bad: true }
			: { label: "allowed in neod", bad: false };
	if (permission.decision === "reject") return { label: "denied", bad: true };
	const { reasonType, source } = permission;
	const by =
		reasonType && DECIDERS.includes(reasonType)
			? reasonType
			: source === "hook"
				? "hook"
				: source?.startsWith("user")
					? "you"
					: null;
	return { label: by ? `allowed by ${by}` : "allowed", bad: false };
}

export { sizeText };

const DIALOG_TOOLS = ["AskUserQuestion", "ExitPlanMode"];

function Chips({ item }: { item: ToolCallItem }) {
	const approvals = useApprovalsContext();
	const permission = permissionChip(
		item,
		approvals.answeredToolUses.has(item.id),
	);
	const persisted = item.result?.persisted;
	const images = item.result?.images ?? 0;
	const inputBig = item.oversize?.bytes;
	const outputBig = item.result?.oversize?.bytes;
	const waiting =
		DIALOG_TOOLS.includes(item.name) && approvals.pendingByToolUse.has(item.id);
	if (
		!permission &&
		!persisted &&
		images <= 0 &&
		!waiting &&
		inputBig === undefined &&
		outputBig === undefined
	)
		return null;
	return (
		<div className="cv-chips">
			{waiting ? (
				<span className="cv-chip">
					{"Waiting for your answer below "}
					<button
						type="button"
						className="cv-more"
						onClick={() =>
							document
								.querySelector(".cv-dock")
								?.scrollIntoView?.({ block: "nearest" })
						}
					>
						Go there
					</button>
				</span>
			) : null}
			{permission ? (
				<span className={`cv-chip${permission.bad ? " is-bad" : ""}`}>
					{permission.label}
				</span>
			) : null}
			{inputBig !== undefined ? (
				<span className="cv-chip">{`input too large to show (${sizeText(inputBig)})`}</span>
			) : null}
			{outputBig !== undefined ? (
				<span className="cv-chip">{`output too large to show (${sizeText(outputBig)})`}</span>
			) : null}
			{persisted ? (
				<span className="cv-chip">{`large output saved (${persisted})`}</span>
			) : null}
			{images > 0 ? (
				<ClaudeImages src={item.result?.src} itemId={item.id} count={images} />
			) : null}
		</div>
	);
}

/** A card whose Body throws must not take the thread down: it falls back to the generic card. */
class Boundary extends Component<
	{ fallback: ReactNode; children: ReactNode },
	{ failed: boolean }
> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	render() {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}

function safely<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

function pick(item: ToolCallItem): CardSpec {
	const spec = cardFor(item.name);
	if (item.orphan) return GENERIC;
	return safely(() => spec.fits?.(item) ?? true, false) ? spec : GENERIC;
}

export function ToolCard({
	item,
	live,
	forceOpen = false,
}: CardProps & {
	/** The chat's search shows this call: its body opens (and stays open when the search moves on). */
	forceOpen?: boolean;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (forceOpen) setOpen(true);
	}, [forceOpen]);
	const env: CardEnv = { agents: useLaneApi()?.agents };
	const spec = item.oversize ? GENERIC : pick(item);
	// a call whose line was too large has no input to show: its header and chips say it, there is no body
	const slim = spec.slim || item.oversize !== undefined;
	const status = statusOf(item, live);
	const target = safely(() => spec.target(item), item.name);
	const word =
		status === "running" || status === "no result"
			? (safely(() => spec.pending?.(item, live, env), null) ?? status)
			: (safely(() => spec.result(item, live, env), null) ??
				(status === "failed" ? "error" : "ok"));
	const tone =
		status === "running" ? "run" : status === "failed" ? "fail" : "ok";
	const { Body } = spec;
	return (
		<div className="asst-m-tool cv-tool">
			<button
				type="button"
				className={`asst-tool is-${tone}`}
				aria-expanded={slim ? undefined : open}
				onClick={() => !slim && setOpen((value) => !value)}
			>
				<span className="asst-ti">
					<Icon
						name={status === "running" ? "loader" : (spec.icon ?? "wrench")}
						spin={status === "running"}
					/>
				</span>
				<span className="asst-tv">{spec.verb}</span>
				{target ? <span className="asst-tt">{target}</span> : null}
				<span className="asst-tr">{word}</span>
				{slim ? null : (
					<span className="asst-tc">
						<Icon name="chevron-right" />
					</span>
				)}
			</button>
			<Chips item={item} />
			{open && !slim ? (
				<div className="asst-tx cv-tx">
					<Boundary fallback={<GENERIC.Body item={item} live={live} />}>
						<Body item={item} live={live} />
					</Boundary>
					<SavedOutput item={item} />
				</div>
			) : null}
		</div>
	);
}

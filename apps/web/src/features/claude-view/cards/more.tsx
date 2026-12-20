import type {
	FullAnswer,
	PatchHunk,
	ThreadItem,
	ToolCallItem,
} from "@neo/server";
import type { ClaudeFullField } from "@neo/shared";
import { type ReactNode, useMemo, useState } from "react";
import { useFull } from "../full";
import { UnifiedDiff } from "./Diff";
import { Folded } from "./Folded";
import { sizeText } from "./size";

// Where the thread shows a text the server cut, these helpers offer the whole of it from the transcript. They offer nothing when
// the item carries no `src` (an older server) or when the thread is not the session's own (`useFull` is null in a lane).

/** The parser ends a cut text with `[... N more characters]`. */
const TEXT_CUT = /\n\[\.\.\. \d+ more characters\]$/;
/** A cut input has a cut string, a replaced string, or a dropped entry somewhere in its JSON. */
const INPUT_CUT = /more characters\]|"\[cut\]"|more items\]|more keys"/;

export const isCut = (text: string | undefined): boolean =>
	text !== undefined && TEXT_CUT.test(text);
export const inputIsCut = (json: string): boolean => INPUT_CUT.test(json);

export function useLoader(
	src: number | undefined,
	itemId: string,
	field: ClaudeFullField,
	cut: boolean,
): (() => Promise<FullAnswer>) | undefined {
	const full = useFull();
	return useMemo(
		() =>
			cut && full && src !== undefined
				? () => full.load(src, itemId, field)
				: undefined,
		[cut, full, src, itemId, field],
	);
}

/** `Folded` of a field of a tool call or of its result, with "Show all" when the shown text was cut. */
export function CutFolded({
	text,
	cut,
	src,
	itemId,
	field,
	lines,
	label,
	moreLabel,
}: {
	text: string;
	cut: boolean;
	src: number | undefined;
	itemId: string;
	field: ClaudeFullField;
	lines?: number;
	label?: string;
	moreLabel?: string;
}) {
	const more = useLoader(src, itemId, field, cut);
	return (
		<Folded
			text={text}
			{...(lines !== undefined ? { lines } : {})}
			{...(label !== undefined ? { label } : {})}
			{...(moreLabel !== undefined ? { moreLabel } : {})}
			{...(more ? { more } : {})}
		/>
	);
}

/** The diff of an Edit or Write result; when the server cut the patch, "Show the full diff" fetches it whole. */
export function PatchDiff({
	item,
	hunks,
}: {
	item: ToolCallItem;
	hunks: PatchHunk[];
}) {
	const cut = item.result?.view?.patchTruncated === true;
	const more = useLoader(item.result?.src, item.id, "patch", cut);
	return (
		<UnifiedDiff hunks={hunks} truncated={cut} {...(more ? { more } : {})} />
	);
}

/** An item whose text the parser may have cut: `children` draws the text it is given (the shown one, then the whole one). */
export function Whole({
	item,
	children,
}: {
	item: Extract<
		ThreadItem,
		{
			kind:
				| "user-message"
				| "assistant-text"
				| "assistant-thinking"
				| "local-command-output";
		}
	>;
	children: (text: string) => ReactNode;
}) {
	const more = useLoader(item.src, item.id, "text", item.cut === true);
	const [whole, setWhole] = useState<Extract<
		FullAnswer,
		{ kind: "text" }
	> | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const load = async () => {
		if (!more || busy) return;
		setBusy(true);
		setError(null);
		try {
			const answer = await more();
			if (answer.kind !== "text") throw new Error("Unexpected answer");
			setWhole(answer);
		} catch (e) {
			setError(
				e instanceof Error && e.message
					? e.message
					: "The message could not be loaded",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			{children(whole?.text ?? item.text)}
			{more && !whole ? (
				<button
					type="button"
					className="cv-more"
					disabled={busy}
					onClick={load}
				>
					{busy ? "Loading" : "Show the whole message"}
				</button>
			) : null}
			{whole?.cut ? (
				<div className="cv-cap">{`The rest is in the terminal (${sizeText(whole.bytes)})`}</div>
			) : null}
			{error ? <div className="cv-warn">{error}</div> : null}
		</>
	);
}

/** The input of a call as collapsed-card JSON; when it was cut, "Show all" fetches the whole input. */
export function InputBody({
	json,
	src,
	itemId,
}: {
	json: string;
	src: number | undefined;
	itemId: string;
}) {
	const more = useLoader(src, itemId, "input", inputIsCut(json));
	return more ? (
		<Folded text={json} more={more} />
	) : (
		<pre className="cv-pre">{json}</pre>
	);
}

/** The button for the output Claude Code saved to a file instead of returning it (read from the session's own `tool-results`). */
export function SavedOutput({ item }: { item: ToolCallItem }) {
	const saved = item.result?.view?.savedName !== undefined;
	const more = useLoader(item.result?.src, item.id, "saved", saved);
	const [whole, setWhole] = useState<Extract<
		FullAnswer,
		{ kind: "text" }
	> | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (!more) return null;
	const load = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			const answer = await more();
			if (answer.kind !== "text") throw new Error("Unexpected answer");
			setWhole(answer);
		} catch (e) {
			setError(
				e instanceof Error && e.message
					? e.message
					: "The saved output could not be loaded",
			);
		} finally {
			setBusy(false);
		}
	};
	const size = item.result?.persisted;
	return (
		<div className="cv-fold">
			{whole ? (
				<Folded text={whole.text} lines={200} />
			) : (
				<button
					type="button"
					className="cv-more"
					disabled={busy}
					onClick={load}
				>
					{busy
						? "Loading"
						: size
							? `Show saved output (${size})`
							: "Show saved output"}
				</button>
			)}
			{whole?.cut ? (
				<div className="cv-cap">{`The rest is in the terminal (${sizeText(whole.bytes)})`}</div>
			) : null}
			{error ? <div className="cv-warn">{error}</div> : null}
		</div>
	);
}

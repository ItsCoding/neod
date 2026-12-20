import {
	type KeyboardEvent,
	type Ref,
	useCallback,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { highlight } from "@/components/ui/code-block";
import { diffLines, type EditorIssue } from "@/features/docker/yaml-tools";

export type EditorHandle = {
	/** Moves the caret to a 1-based line and scrolls it into view. */
	goto(line: number): void;
	focus(): void;
};

const LINE_HEIGHT = 20;
const PAD = 10;
/** Above this many lines the highlighted copy and the gutter are left out: the textarea alone stays fast. */
const LITE_LINES = 3000;

/**
 * A small code editor for compose files: a transparent textarea over a highlighted copy, a line gutter with problem
 * markers and a "changed since deployed" bar, the current line, Tab/Enter handling. No dependency (port of the click
 * dummy's editor).
 */
export function ComposeEditor({
	value,
	onChange,
	readOnly = false,
	issues = [],
	base,
	height = 440,
	label = "Compose file",
	handle,
	language = "yaml",
}: {
	value: string;
	onChange?: (value: string) => void;
	readOnly?: boolean;
	issues?: EditorIssue[];
	/** The deployed text: lines that differ get a green bar in the gutter. */
	base?: string | null;
	height?: number;
	label?: string;
	handle?: Ref<EditorHandle>;
	/** "plain" for any other text: no highlighting, and Enter only keeps the indent. */
	language?: "yaml" | "plain";
}) {
	const ta = useRef<HTMLTextAreaElement>(null);
	const hl = useRef<HTMLPreElement>(null);
	const gutter = useRef<HTMLDivElement>(null);
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const lines = useMemo(() => value.split("\n"), [value]);
	const lite = lines.length > LITE_LINES;

	const byLine = useMemo(() => {
		const map = new Map<number, EditorIssue[]>();
		for (const issue of issues) {
			map.set(issue.line, [...(map.get(issue.line) ?? []), issue]);
		}
		return map;
	}, [issues]);
	const changed = useMemo(() => {
		if (base === undefined || base === null) return new Set<number>();
		const set = new Set<number>();
		for (const op of diffLines(base, value))
			if (op.t === "+" && op.b !== undefined) set.add(op.b);
		return set;
	}, [base, value]);

	const syncScroll = useCallback(() => {
		const el = ta.current;
		if (!el) return;
		if (hl.current)
			hl.current.style.transform = `translate(${-el.scrollLeft}px, ${-el.scrollTop}px)`;
		if (gutter.current)
			gutter.current.style.transform = `translateY(${-el.scrollTop}px)`;
	}, []);

	const readCaret = () => {
		const el = ta.current;
		if (!el) return;
		setCaret(el.value.slice(0, el.selectionStart).split("\n").length - 1);
	};

	useImperativeHandle(
		handle,
		() => ({
			goto(line: number) {
				const el = ta.current;
				if (!el) return;
				const index = Math.max(0, line - 1);
				const offset =
					el.value.split("\n").slice(0, index).join("\n").length +
					(index ? 1 : 0);
				el.focus({ preventScroll: true });
				el.setSelectionRange(offset, offset);
				const top = index * LINE_HEIGHT;
				if (
					top < el.scrollTop ||
					top > el.scrollTop + el.clientHeight - LINE_HEIGHT * 3
				)
					el.scrollTop = Math.max(0, top - el.clientHeight / 3);
				el.scrollLeft = 0;
				syncScroll();
				setCaret(index);
			},
			focus: () => ta.current?.focus(),
		}),
		[syncScroll],
	);

	const commit = (el: HTMLTextAreaElement) => {
		onChange?.(el.value);
		readCaret();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		const el = event.currentTarget;
		if (readOnly) return;
		const v = el.value;
		const s = el.selectionStart;
		const e = el.selectionEnd;
		if (event.key === "Tab") {
			event.preventDefault();
			const start = v.lastIndexOf("\n", s - 1) + 1;
			if (s !== e && v.slice(s, e).includes("\n")) {
				const block = v.slice(start, e);
				const next = event.shiftKey
					? block.replace(/^ {1,2}/gm, "")
					: block.replace(/^/gm, "  ");
				el.setRangeText(next, start, e, "select");
			} else if (event.shiftKey) {
				if (v.slice(start, start + 2) === "  ") {
					el.setRangeText("", start, start + 2, "preserve");
					el.selectionStart = el.selectionEnd = Math.max(start, s - 2);
				}
			} else {
				el.setRangeText("  ", s, e, "end");
			}
			commit(el);
		} else if (event.key === "Enter") {
			event.preventDefault();
			const start = v.lastIndexOf("\n", s - 1) + 1;
			const line = v.slice(start, s);
			const indent = /^ */.exec(line)?.[0] ?? "";
			const extra =
				language === "yaml" && /:\s*$/.test(line.replace(/\s*#.*$/, ""))
					? "  "
					: "";
			el.setRangeText(`\n${indent}${extra}`, s, e, "end");
			commit(el);
		}
	};

	return (
		<div
			className={`dkr-ed${readOnly ? " is-ro" : ""}${lite ? " is-lite" : ""}`}
			style={{ "--ed-h": `${height}px` } as React.CSSProperties}
		>
			<div className="dkr-ed-gut" aria-hidden="true">
				<div className="dkr-ed-gin" ref={gutter}>
					{(lite ? [] : lines).map((_, i) => {
						const here = byLine.get(i + 1);
						const kind = here
							? here.some((x) => x.level === "error")
								? "err"
								: "warn"
							: "";
						return (
							<span
								// biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity
								key={i}
								className={`ln${kind ? ` has-${kind}` : ""}${changed.has(i + 1) ? " is-chg" : ""}${i === caret ? " is-cur" : ""}`}
								title={here?.map((x) => x.message).join(" · ")}
							>
								{here ? <i className="mk" /> : null}
								{i + 1}
							</span>
						);
					})}
				</div>
			</div>
			<div className="dkr-ed-main">
				<div
					className="dkr-ed-cur"
					hidden={readOnly && !focused}
					style={{ transform: `translateY(${PAD + caret * LINE_HEIGHT}px)` }}
				/>
				<pre className="dkr-ed-hl" aria-hidden="true" ref={hl}>
					{(lite ? [] : lines).map((line, i) => {
						const here = byLine.get(i + 1);
						return (
							<span
								// biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity
								key={i}
								className={`l${here ? (here.some((x) => x.level === "error") ? " has-err" : " has-warn") : ""}`}
							>
								{language === "yaml" ? highlight(line, "yaml") : line}
								{"\n"}
							</span>
						);
					})}
				</pre>
				<textarea
					ref={ta}
					className="dkr-ed-ta"
					value={value}
					readOnly={readOnly}
					spellCheck={false}
					wrap="off"
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					aria-label={label}
					onChange={(e) => commit(e.currentTarget)}
					onScroll={syncScroll}
					onKeyDown={onKeyDown}
					onKeyUp={readCaret}
					onClick={readCaret}
					onSelect={readCaret}
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
				/>
			</div>
		</div>
	);
}

/** The clickable list of problems under the editor. */
export function ProblemList({
	issues,
	lineCount,
	onGoto,
}: {
	issues: EditorIssue[];
	lineCount: number;
	onGoto: (line: number) => void;
}) {
	const [all, setAll] = useState(false);
	const errors = issues.filter((i) => i.level === "error").length;
	const warnings = issues.length - errors;
	if (issues.length === 0) {
		return (
			<div className="dkr-probs">
				<div className="dkr-probs-h is-ok">
					<Icon name="check-circle" size="sm" />
					<b>No problems found</b>
					<span>{lineCount} lines</span>
				</div>
			</div>
		);
	}
	const shown = all ? issues : issues.slice(0, 4);
	return (
		<div className="dkr-probs">
			<div className={`dkr-probs-h ${errors ? "is-bad" : "is-warn"}`}>
				<Icon name={errors ? "alert-circle" : "alert-triangle"} size="sm" />
				<b>
					{errors ? `${errors} error${errors > 1 ? "s" : ""}` : ""}
					{errors && warnings ? " · " : ""}
					{warnings ? `${warnings} warning${warnings > 1 ? "s" : ""}` : ""}
				</b>
				<span>click a problem to jump to it</span>
			</div>
			<ul>
				{shown.map((issue, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: issues have no identity
					<li key={i}>
						<button
							type="button"
							className={`is-${issue.level}`}
							onClick={() => onGoto(issue.line)}
						>
							<Icon
								name={issue.level === "error" ? "x-circle" : "alert-triangle"}
								size="sm"
							/>
							<span className="mono ln">Line {issue.line}</span>
							<span>{issue.message}</span>
						</button>
					</li>
				))}
			</ul>
			{issues.length > 4 ? (
				<button
					type="button"
					className="dkr-probs-more"
					onClick={() => setAll(!all)}
				>
					{all ? "Show fewer" : `Show all ${issues.length}`}
				</button>
			) : null}
		</div>
	);
}

import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";
export type LogLine = { t: string; level: LogLevel; msg: string };

/** Mono log view with level colours and a Follow toggle that keeps the newest line in view. */
export function LogViewer({
	lines,
	title = "logs",
	sub,
	height = 260,
	follow: initialFollow = true,
	dimFirst = 0,
}: {
	lines: LogLine[];
	title?: string;
	sub?: string;
	height?: number;
	follow?: boolean;
	/** Number of leading lines shown dimmed (history before "now"). */
	dimFirst?: number;
}) {
	const [follow, setFollow] = useState(initialFollow);
	const body = useRef<HTMLDivElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when lines arrive
	useEffect(() => {
		const el = body.current;
		if (follow && el) el.scrollTop = el.scrollHeight;
	}, [follow, lines]);
	return (
		<div
			className="logv"
			style={{ "--logv-h": `${height}px` } as React.CSSProperties}
		>
			<div className="logv-h">
				<b>{title}</b>
				<span className="row g8">
					<span className="dim">{sub}</span>
					<button
						type="button"
						className="follow"
						aria-pressed={follow}
						onClick={() => setFollow(!follow)}
					>
						<Icon name="arrow-down" size="xs" />
						Follow
					</button>
				</span>
			</div>
			<div
				className="logv-b"
				ref={body}
				role="log"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable log must be reachable by keyboard
				tabIndex={0}
				aria-label={`${title} log`}
			>
				{lines.map((l, i) => (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: append-only log
						key={i}
						className={clsx("ll", i < dimFirst && "is-old")}
					>
						<span className="lt">{l.t}</span>
						<span className={`lv lv-${l.level}`}>{l.level}</span>
						{l.msg}
					</span>
				))}
			</div>
		</div>
	);
}

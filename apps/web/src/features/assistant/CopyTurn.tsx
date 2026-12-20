import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/features/terminal/clipboard";

/** How long "Copied" (or "Copy failed") stays before the button says Copy again. */
export const FEEDBACK_MS = 1500;

/**
 * The copy button of one assistant answer: it puts the answer's Markdown on the clipboard and says so for a moment. The label is
 * the accessible name. A browser that refuses the copy says "Copy failed", never "Copied". The Markdown is built by `getText` when
 * the owner clicks, so a long chat does not build the text of every answer on each render.
 */
export function CopyTurn({ getText }: { getText(): string }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);

	const copy = async () => {
		let next: "copied" | "failed";
		try {
			await copyText(getText());
			next = "copied";
		} catch {
			next = "failed";
		}
		setState(next);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setState("idle"), FEEDBACK_MS);
	};

	const label =
		state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy";
	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				icon={state === "copied" ? "check" : "copy"}
				className="asst-copy"
				title="Copy this answer as Markdown"
				onClick={() => void copy()}
			>
				{label}
			</Button>
			{/* The result, as a polite live region: a screen reader announces it without moving focus. */}
			<span className="sr-only" aria-live="polite">
				{state === "idle" ? "" : label}
			</span>
		</>
	);
}

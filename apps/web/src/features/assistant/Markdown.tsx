import type { ComponentProps } from "react";
import { Streamdown } from "streamdown";
import { AnswerDiagram, AnswerStreams } from "./AnswerDiagram";

// Model output as Markdown. Markup that could run code is never rendered, and no image is drawn: the browser would request
// the address at once, with whatever the model put in it (a way to send data out). The owner sees the alt text and the
// address as text instead, and nothing is requested.

/** What an image becomes: text. Exported so that the rule is tested without a renderer. */
export function imageAsText(props: { alt?: string; src?: string }): string {
	return `[image: ${props.alt ?? ""}] (${props.src ?? ""})`;
}

function ImageAsText(props: { alt?: string; src?: string }) {
	return <span>{imageAsText(props)}</span>;
}

// A media source element outside any media element is kept by the sanitizer; it is drawn as nothing.
const Nothing = () => null;

/** The renderer's component overrides. `img` and `source` are the security rule; `strong` keeps bold a real <strong>. */
export const MARKDOWN_COMPONENTS = {
	strong: "strong" as const,
	img: ImageAsText,
	source: Nothing,
};

/** A block in one of these languages is drawn by neod. */
const DRAWN = {
	renderers: [{ language: "mermaid", component: AnswerDiagram }],
};

/** `animating` is true while the message streams: the renderer then closes unfinished markup as it goes. */
export function Markdown(props: {
	children: string;
	animating?: boolean;
	className?: string;
}) {
	return (
		<AnswerStreams.Provider value={props.animating ?? false}>
			<Streamdown
				className={props.className}
				mode={props.animating ? "streaming" : "static"}
				isAnimating={props.animating}
				components={
					MARKDOWN_COMPONENTS as unknown as ComponentProps<
						typeof Streamdown
					>["components"]
				}
				plugins={DRAWN}
				controls={false}
				linkSafety={{ enabled: true }}
			>
				{props.children}
			</Streamdown>
		</AnswerStreams.Provider>
	);
}

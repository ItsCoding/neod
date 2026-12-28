import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { type EngineScene, MapEngine } from "./engine";
import { Glyph } from "./glyph";
import { badges, KIND_WORDS, nameOf } from "./model";

const reducedMotion = () =>
	window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const KEY = [
	{ kind: "project", text: "Project" },
	{ kind: "topic", text: "Topic" },
	{ kind: "page", text: "Page" },
	{ kind: "fact", text: "Fact" },
	{ kind: "conversation", text: "Conversation" },
	{ kind: "fact", text: "Check this", node: { doubt: true } },
	{ kind: "fact", text: "Old, paler", node: { old: true } },
	{ kind: "fact", text: "Replaced", node: { replaced: true } },
	{ kind: "fact", text: "Wrong", node: { replaced: true, wrong: true } },
] as const;
/** The shapes of the map of projects and topics. */
const TOPICS_KEY = KEY.filter((k) =>
	["Project", "Topic", "Fact"].includes(k.text),
);

function Tool({
	icon,
	label,
	onClick,
}: {
	icon: IconName;
	label: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className="icon-btn"
			aria-label={label}
			title={label}
			onClick={onClick}
		>
			<Icon name={icon} size="sm" />
		</button>
	);
}

/** The graph: one canvas, what lies over it, and what a screen reader is told about it. */
export function MapGraph({
	scene,
	sheet,
	card,
	status,
	tools,
	legendOpen,
	topicsAlone,
	onPick,
	onOpen,
	onOpenBubble,
	onCloseGroups,
}: {
	scene: EngineScene;
	/** A phone: the card lies at the bottom. */
	sheet: boolean;
	card: ReactNode;
	status: ReactNode;
	/** More buttons beside the zoom. */
	tools?: ReactNode;
	legendOpen: boolean;
	/** Only projects and topics are drawn: the key names no other shapes. */
	topicsAlone?: boolean;
	onPick: (id: string | null, by: "pointer" | "keys") => void;
	onOpen: (id: string) => void;
	onOpenBubble: (id: string) => void;
	onCloseGroups: () => void;
}) {
	const host = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const cardBox = useRef<HTMLDivElement>(null);
	const engine = useRef<MapEngine | null>(null);
	const [said, setSaid] = useState("");
	/** Whether the keyboard is on the card: when the card goes, it goes back to the drawing. */
	const inCard = useRef(false);
	useEffect(() => {
		if (card || !inCard.current) return;
		inCard.current = false;
		canvas.current?.focus({ preventScroll: true });
	}, [card]);
	// the engine is made once; what it calls is always the newest
	const on = useRef({ onPick, onOpen, onOpenBubble, onCloseGroups, sheet });
	on.current = { onPick, onOpen, onOpenBubble, onCloseGroups, sheet };

	useEffect(() => {
		if (!canvas.current || !host.current) return;
		const made = new MapEngine(
			canvas.current,
			host.current,
			{
				pick: (id, by) => on.current.onPick(id, by),
				open: (id) => on.current.onOpen(id),
				openBubble: (id) => on.current.onOpenBubble(id),
				closeGroups: () => on.current.onCloseGroups(),
				say: setSaid,
			},
			{
				reducedMotion,
				card: () => cardBox.current,
				sheet: () => on.current.sheet,
			},
		);
		engine.current = made;
		return () => {
			made.destroy();
			engine.current = null;
		};
	}, []);

	// after every render: the card may have changed its size, and the camera is only moved by what changed in the scene
	useEffect(() => engine.current?.update(scene));

	const chosen = scene.selected
		? scene.index.byId.get(scene.selected)
		: undefined;
	const links = chosen ? (scene.index.near.get(chosen.id)?.size ?? 0) : 0;
	const found = chosen && scene.results && !scene.results.has(chosen.id);
	const told = chosen
		? `${KIND_WORDS[chosen.kind]}: ${nameOf(chosen)}. ${badges(chosen)
				.map((b) => `${b.text}. `)
				.join("")}Linked to ${links}.${found ? " Not in your results." : ""}`
		: null;
	useEffect(() => {
		if (told) setSaid(told);
	}, [told]);

	return (
		<div className="mm-graph" ref={host} data-sheet={sheet || undefined}>
			{/* biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: the arrows move inside it, a screen reader must hand them on */}
			<canvas
				className="mm-canvas"
				ref={canvas}
				tabIndex={0}
				role="application"
				aria-label="Map of the memory as a picture. Arrow keys move along the lines, Enter opens, plus and minus zoom, 0 shows everything, Escape goes back. The same items are in the list."
			/>
			{card ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: it only notes where the keyboard is
				<div
					className="mm-gcard"
					ref={cardBox}
					data-map-reserve
					onFocus={() => {
						inCard.current = true;
					}}
					onBlur={(event) => {
						// a removed card sends no blur with a next place
						if (event.relatedTarget) inCard.current = false;
					}}
				>
					{card}
				</div>
			) : null}
			<div className="mm-gtools" data-map-reserve>
				<Tool
					icon="plus"
					label="Zoom in"
					onClick={() => engine.current?.zoom(1.3)}
				/>
				<Tool
					icon="minus"
					label="Zoom out"
					onClick={() => engine.current?.zoom(1 / 1.3)}
				/>
				<Tool
					icon="maximize"
					label="Show everything"
					onClick={() => engine.current?.fit()}
				/>
				{tools}
			</div>
			{status ? (
				<div className="mm-gstatus" data-map-reserve>
					{status}
				</div>
			) : null}
			<details className="mm-glegend" open={legendOpen} data-map-reserve>
				<summary>What the shapes mean</summary>
				<ul>
					{(topicsAlone ? TOPICS_KEY : KEY).map((k) => (
						<li key={k.text}>
							<Glyph kind={k.kind} node={"node" in k ? k.node : undefined} />
							{k.text}
						</li>
					))}
				</ul>
			</details>
			<div className="mm-gkeys" aria-hidden="true" data-map-reserve>
				<kbd>←↑→↓</kbd> move along lines <kbd>Enter</kbd> open <kbd>+</kbd>
				<kbd>−</kbd> zoom <kbd>0</kbd> show all <kbd>Esc</kbd> back
			</div>
			<div className="sr-only" aria-live="polite">
				{said}
			</div>
		</div>
	);
}

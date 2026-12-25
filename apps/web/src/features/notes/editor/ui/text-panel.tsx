// Colours or alignment for where the cursor is, as the "/" menu asks for them.
import { useEditorPlugin, usePluginOption } from "platejs/react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
	ALIGNS,
	alignOf,
	setAlign,
	setColour,
	TextPanelPlugin,
} from "../text-style";
import { cursorPlace } from "./cursor-place";
import { ALIGN_LOOKS, Swatches } from "./text-style-buttons";
import "./text.css";

export function TextPanel() {
	const { editor, setOption } = useEditorPlugin(TextPanelPlugin);
	const panel = usePluginOption(TextPanelPlugin, "panel");
	const box = useRef<HTMLDivElement>(null);

	// Escape or a press beside it closes it.
	useEffect(() => {
		if (!panel) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setOption("panel", null);
			editor.tf.focus();
		};
		const onPointer = (event: Event) => {
			if (!box.current?.contains(event.target as Node))
				setOption("panel", null);
		};
		box.current?.querySelector("button")?.focus();
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("pointerdown", onPointer, true);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pointerdown", onPointer, true);
		};
	}, [panel, editor, setOption]);

	if (!panel) return null;
	const done = () => {
		setOption("panel", null);
		editor.tf.focus();
	};
	return createPortal(
		<div
			aria-label={panel === "colour" ? "Colours" : "Alignment"}
			className="nt-panel ignore-click-outside/toolbar"
			ref={box}
			role={panel === "colour" ? "dialog" : "menu"}
			style={cursorPlace()}
		>
			{panel === "colour" ? (
				<Swatches
					onPick={(kind, colour) => {
						setColour(editor, kind, colour);
						done();
					}}
				/>
			) : (
				ALIGNS.map((align) => {
					const { name, Icon } = ALIGN_LOOKS[align];
					return (
						<button
							aria-checked={alignOf(editor.api.block()?.[0].align) === align}
							key={align}
							onClick={() => {
								setAlign(editor, align);
								done();
							}}
							role="menuitemradio"
							type="button"
						>
							<Icon aria-hidden />
							{name}
						</button>
					);
				})
			)}
		</div>,
		document.body,
	);
}

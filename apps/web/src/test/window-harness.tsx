import type { ReactNode } from "react";
import { LayerContext, useWindowLayer } from "@/components/ui/layer";

/**
 * A stand-in for a desktop window, for tests (and as the reference for `WindowFrame`).
 *
 * It builds the structure the window manager must build, with the same `useWindowLayer` hook:
 *
 * ```
 * <div data-testid="window-<id>" data-active>          the window frame
 *   <div data-testid="window-<id>-title">              title bar (never inert)
 *   <div class="layer-body" inert={dialogOpen}>         the window body: `children`, inert while a dialog is open
 *   <div class="layer-root" data-testid="window-<id>-layer">   the overlay layer: dialogs, menus, tooltips land here
 * ```
 *
 * `active` plays "this window is focused". It is read when an event happens (Escape, auto focus), so a
 * test changes it with `rerender` or from state. Children render once the layer exists, as in a real window.
 *
 * ```tsx
 * render(
 *   <>
 *     <TestWindow id="a" active><Page /></TestWindow>
 *     <TestWindow id="b" active={false}><Page /></TestWindow>
 *     <button type="button">Dock</button>
 *   </>,
 * );
 * ```
 */
export function TestWindow({
	id,
	active = true,
	children,
}: {
	id: string;
	active?: boolean;
	children: ReactNode;
}) {
	const { value, layerRef, bodyRef, ready, dialogOpen } = useWindowLayer(
		() => active,
	);
	return (
		<LayerContext.Provider value={value}>
			<section
				data-testid={`window-${id}`}
				data-active={active}
				aria-label={`Window ${id}`}
				style={{ position: "relative", width: 480, height: 320 }}
			>
				<header data-testid={`window-${id}-title`}>
					<button type="button">{`Close ${id}`}</button>
				</header>
				<div
					ref={bodyRef}
					className="layer-body"
					data-testid={`window-${id}-body`}
					inert={dialogOpen}
				>
					{ready ? children : null}
				</div>
				<div
					ref={layerRef}
					className="layer-root"
					data-testid={`window-${id}-layer`}
				/>
			</section>
		</LayerContext.Provider>
	);
}

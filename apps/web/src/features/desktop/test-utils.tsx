import type { DesktopPrefs } from "@neo/shared";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { ToastProvider } from "@/components/ui/toast";
import { ThemeProvider } from "@/lib/theme";
import { DesktopProvider } from "./context";
import { createInitialState } from "./reducer";
import {
	createController,
	createDesktopStore,
	type DesktopController,
} from "./store";
import type { Rect } from "./types";

export const TEST_AREA: Rect = { x: 0, y: 0, w: 1200, h: 700 };

/** A controller on a fresh store, for component tests. */
export function testController(
	options: {
		pins?: string[];
		onLimit?: () => void;
		onPrefsChange?: (next: DesktopPrefs) => void;
	} = {},
): DesktopController {
	return createController({
		store: createDesktopStore(createInitialState(TEST_AREA)),
		pins: options.pins ?? [],
		onLimit: options.onLimit,
		onPrefsChange: options.onPrefsChange,
	});
}

/** Renders `ui` inside the providers the desktop needs (controller, theme, toasts). */
export function renderDesktop(
	ui: ReactElement,
	controller: DesktopController = testController(),
): RenderResult & { controller: DesktopController } {
	const result = render(
		<ThemeProvider>
			<ToastProvider>
				<DesktopProvider controller={controller}>{ui}</DesktopProvider>
			</ToastProvider>
		</ThemeProvider>,
	);
	return { controller, ...result };
}

export function openWindow(
	controller: DesktopController,
	key: string,
	extra: Partial<Parameters<DesktopController["open"]>[0]> = {},
) {
	return controller.open({
		app: key.split(":")[0] ?? key,
		key,
		title: key,
		size: { w: 600, h: 400 },
		min: { w: 300, h: 200 },
		...extra,
	});
}

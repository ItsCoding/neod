import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderResult, render } from "@testing-library/react";
import { onTestFinished, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { appsFor } from "@/features/desktop/builtin-apps";
import { DesktopShell } from "@/features/desktop/DesktopShell";
import PhoneShell from "@/features/native/PhoneShell";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { mockViewport } from "./media";

/**
 * The features of a typical host for a test: the apps that need nothing from the server to sit in the shell. The Assistant,
 * Activity and Maintenance feed the Dock and the desktop with live data (badges, widgets): a test that wants them passes
 * `features` and mocks what they read.
 */
export const NATIVE_TEST_FEATURES: readonly FeatureId[] = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"notes",
];

export type RenderNativeOptions = {
	device: "desktop" | "phone";
	/** The shell's width in px (default 1440 on a desktop, 390 on a phone): the phone dock's slot count and every app frame follow it. */
	width?: number;
	/**
	 * What an element measures where it is not the shell's width (a pane of a split window, which the file browser asks for
	 * itself). Left out, or undefined for an element, it is the shell's.
	 */
	widthOf?: (target: Element) => number | undefined;
	features?: readonly FeatureId[];
};

/**
 * Renders the native shell at `href` the way `/desktop?open=<href>` does: a window of the app on a desktop, the app full
 * screen on a phone. Stubs what jsdom lacks (the device's media queries, the width the app frames measure) and seeds the
 * queries the shell itself reads, so a test only has to mock what its own pages fetch. The stubs are undone when the test ends.
 */
export function renderNative(
	href: string,
	options: RenderNativeOptions,
): RenderResult & { queryClient: QueryClient } {
	const { device } = options;
	const width = options.width ?? (device === "phone" ? 390 : 1440);
	const features = options.features ?? NATIVE_TEST_FEATURES;

	mockViewport(device === "desktop");
	vi.stubGlobal("innerWidth", width);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private readonly cb: ResizeObserverCallback) {}
			observe(target: Element) {
				this.cb(
					[
						{
							target,
							contentRect: {
								width: options.widthOf?.(target) ?? width,
								height: 0,
							},
						} as ResizeObserverEntry,
					],
					this as unknown as ResizeObserver,
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});

	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	queryClient.setQueryData(["features"], [...features]);
	const apps = appsFor(features);
	const shell =
		device === "phone" ? (
			<PhoneShell apps={apps} initialOpen={href} />
		) : (
			<DesktopShell apps={apps} initialOpen={href} />
		);
	const view = render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>{shell}</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return { ...view, queryClient };
}

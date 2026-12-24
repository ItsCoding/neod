/** A window with unsaved text: closing it asks, and so does another address for the same window. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ThemeProvider } from "@/lib/theme";
import { useKeepMounted } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { appsFor } from "./builtin-apps";
import { DesktopProvider, OpenHrefProvider } from "./context";
import { openHref } from "./open-href";
import { testController } from "./test-utils";
import { WindowFrame } from "./WindowFrame";
import { WindowRouterHost } from "./WindowRouterHost";

const idle = vi.hoisted(() => () => ({
	subscribe: () => ({ unsubscribe: () => {} }),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: vi.fn().mockResolvedValue(["machines"]) } },
		machines: { watch: idle() },
		boxes: { watch: idle() },
		host: {
			info: { query: vi.fn().mockResolvedValue({ hostname: "neo-host" }) },
		},
	},
}));

vi.mock("@/features/machines/detail/MachineDetailPage", () => ({
	resolveTab: () => "overview",
	MachineDetailPage: () => {
		const [text, setText] = useState("");
		useKeepMounted(text !== "");
		return (
			<input
				aria-label="compose"
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
		);
	},
}));

beforeEach(() => mockViewport(true));

const APPS = appsFor(["home", "machines"]);

/** The window at whatever the store says, as the shell renders it. */
function Live({
	controller,
	id,
}: {
	controller: ReturnType<typeof testController>;
	id: string;
}) {
	const at = useSyncExternalStore(
		controller.store.subscribe,
		() => controller.store.getState().windows[id]?.href,
	);
	if (!at) return null;
	return (
		<WindowFrame id={id}>
			<WindowRouterHost id={id} href={at} />
		</WindowFrame>
	);
}

function renderWindow() {
	const controller = testController();
	const id = openHref(controller, APPS, "/machines/web01") as string;
	const href = () => controller.store.getState().windows[id]?.href;
	render(
		<ThemeProvider>
			<ToastProvider>
				<QueryClientProvider client={new QueryClient()}>
					<DesktopProvider controller={controller}>
						<OpenHrefProvider
							value={(target) => openHref(controller, APPS, target)}
						>
							<Live controller={controller} id={id} />
						</OpenHrefProvider>
					</DesktopProvider>
				</QueryClientProvider>
			</ToastProvider>
		</ThemeProvider>,
	);
	const open = (target: string) =>
		act(() => void openHref(controller, APPS, target));
	return { href, open };
}

const compose = () =>
	screen.queryByLabelText("compose") as HTMLInputElement | null;

describe("a window with unsaved text", () => {
	it("asks before it closes", async () => {
		const user = userEvent.setup();
		renderWindow();
		await user.type(await screen.findByLabelText("compose"), "services:");
		await user.click(screen.getByRole("button", { name: /^Close/ }));
		expect(
			await screen.findByText(/Unsaved text or a running upload/),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Keep open" }));
		expect(compose()?.value).toBe("services:");
	});

	it("asks before another address takes the screen away", async () => {
		const user = userEvent.setup();
		const { href, open } = renderWindow();
		await user.type(await screen.findByLabelText("compose"), "services:");
		for (let time = 0; time < 2; time++) {
			open("/machines/library");
			await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
			await user.click(screen.getByRole("button", { name: "Keep editing" }));
			expect(compose()?.value).toBe("services:");
			expect(href()).toBe("/machines/web01");
		}
		open("/machines/library");
		await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
		await user.click(screen.getByRole("button", { name: "Discard changes" }));
		await waitFor(() => expect(compose()).toBeNull());
		expect(href()).toBe("/machines/library");
	});
});

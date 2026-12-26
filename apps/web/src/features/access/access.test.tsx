import {
	APP_IDS,
	type AppId,
	type Level,
	type Network,
	refusalMessage,
} from "@neo/shared";
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { observable } from "@trpc/server/observable";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { AppFrame } from "@/features/native/AppFrame";
import { refusalLink } from "@/lib/access-refusals";
import { onceAllowedMore } from "@/lib/allowed-more";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { GoneApp } from "./GoneApp";
import { accessPolicyKey } from "./keys";
import { AccessProvider } from "./useAccess";
import { ViewOnlyBanner } from "./ViewOnlyBanner";

const api = vi.hoisted(() => ({
	access: { mine: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function mine(
	over: Partial<Record<AppId, Level>>,
	options: { network?: Network } = {},
) {
	return {
		network: options.network ?? "tailscale",
		ip: "100.101.102.103",
		levels: {
			...Object.fromEntries(APP_IDS.map((app) => [app, "full"])),
			...over,
		},
		totpEnrolled: true,
	};
}

function renderWith(ui: React.ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<AccessProvider>{ui}</AccessProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

/** What `access.watch` says to the page that listens. */
let say: (message: { revision: string }) => void = () => {};
beforeEach(() => {
	mockViewport(true);
	api.access.mine.query.mockReset().mockResolvedValue(mine({}));
	api.access.watch.subscribe
		.mockReset()
		.mockImplementation((_input, handlers) => {
			say = handlers.onData;
			return { unsubscribe: () => {} };
		});
});

/** A page with data of two apps on it. */
function Rows({
	docker,
	files,
}: {
	docker: () => Promise<string>;
	files: () => Promise<string>;
}) {
	useQuery({ queryKey: ["docker", "rows"], queryFn: docker });
	useQuery({ queryKey: ["files", "rows"], queryFn: files });
	return <ViewOnlyBanner app="docker" />;
}

/** A page that shows the stored policy, as Access by network and the passkeys card do. */
function ShowsPolicy({ read }: { read: () => Promise<string> }) {
	useQuery({ queryKey: accessPolicyKey, queryFn: read });
	return null;
}

describe("a policy that changed", () => {
	async function page() {
		const docker = vi.fn().mockResolvedValue("rows");
		const files = vi.fn().mockResolvedValue("rows");
		renderWith(<Rows docker={docker} files={files} />);
		await waitFor(() => expect(files).toHaveBeenCalledTimes(1));
		say({ revision: "a" });
		return { docker, files };
	}

	it("does nothing on the page when this network may do what it could before", async () => {
		const { docker, files } = await page();
		say({ revision: "a" });
		expect(api.access.mine.query).toHaveBeenCalledTimes(1);
		say({ revision: "b" });
		await waitFor(() => expect(api.access.mine.query).toHaveBeenCalledTimes(2));
		expect(docker).toHaveBeenCalledTimes(1);
		expect(files).toHaveBeenCalledTimes(1);
	});

	it("reads the stored policy again for a page that shows it, also when no level here changed", async () => {
		const policy = vi.fn().mockResolvedValue("policy");
		renderWith(<ShowsPolicy read={policy} />);
		await waitFor(() => expect(policy).toHaveBeenCalledTimes(1));
		say({ revision: "a" });
		say({ revision: "a" });
		expect(policy).toHaveBeenCalledTimes(1);
		say({ revision: "b" });
		await waitFor(() => expect(policy).toHaveBeenCalledTimes(2));
	});

	it("tells a terminal that was refused to ask again when the page is looked at again", async () => {
		await page();
		const again = vi.fn();
		onceAllowedMore(again, { onReturn: true });
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(again).toHaveBeenCalledTimes(1);
	});

	it("reads again what belongs to the apps whose level changed, and nothing else", async () => {
		const { docker, files } = await page();
		api.access.mine.query.mockResolvedValue(mine({ docker: "view" }));
		say({ revision: "b" });
		expect(
			await screen.findByText(
				"View only from Tailscale · changes need your LAN",
			),
		).toBeTruthy();
		await waitFor(() => expect(docker).toHaveBeenCalledTimes(2));
		expect(files).toHaveBeenCalledTimes(1);
	});

	it("tells what was refused to ask again when a level goes up, not when one goes down", async () => {
		api.access.mine.query.mockResolvedValue(mine({ docker: "hidden" }));
		await page();
		const again = vi.fn();
		onceAllowedMore(again);
		api.access.mine.query.mockResolvedValue(
			mine({ docker: "hidden", files: "view" }),
		);
		say({ revision: "b" });
		await waitFor(() => expect(api.access.mine.query).toHaveBeenCalledTimes(2));
		expect(again).not.toHaveBeenCalled();
		api.access.mine.query.mockResolvedValue(mine({ files: "view" }));
		say({ revision: "c" });
		await waitFor(() => expect(again).toHaveBeenCalledTimes(1));
	});
});

describe("a window whose app is not offered", () => {
	it("carries the sentence of a refused call when the network hides the app", async () => {
		api.access.mine.query.mockResolvedValue(mine({ activity: "hidden" }));
		renderWith(<GoneApp app="activity" className="gone" />);
		expect(
			await screen.findByText(
				refusalMessage("activity", "tailscale", "hidden"),
			),
		).toBeTruthy();
	});

	it("names the last of the apps a window is made of", async () => {
		api.access.mine.query.mockResolvedValue(
			mine({ hostTerminal: "hidden", shells: "hidden" }),
		);
		renderWith(<GoneApp app="terminal" className="gone" />);
		expect(
			await screen.findByText(refusalMessage("shells", "tailscale", "hidden")),
		).toBeTruthy();
	});

	it("says only that it is not available when the levels are not the reason", async () => {
		renderWith(<GoneApp app="activity" className="gone" />);
		expect(await screen.findByText("This app is not available.")).toBeTruthy();
	});
});

describe("the view only banner", () => {
	it("says changes need the LAN for a view only app", async () => {
		api.access.mine.query.mockResolvedValue(mine({ docker: "view" }));
		renderWith(<ViewOnlyBanner app="docker" />);
		expect(
			await screen.findByText(
				"View only from Tailscale · changes need your LAN",
			),
		).toBeTruthy();
		// No Unlock button of any kind: the code level is gone.
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("says where to change the policy when the LAN itself is view only", async () => {
		api.access.mine.query.mockResolvedValue(
			mine({ docker: "view" }, { network: "lan" }),
		);
		renderWith(<ViewOnlyBanner app="docker" />);
		expect(
			await screen.findByText(
				"View only from your LAN · change it in Settings › Access by network",
			),
		).toBeTruthy();
	});

	it("is not there for a full app or for the Overview", async () => {
		api.access.mine.query.mockResolvedValue(mine({ docker: "full" }));
		renderWith(
			<>
				<ViewOnlyBanner app="docker" />
				<ViewOnlyBanner app="home" />
			</>,
		);
		await waitFor(() => expect(api.access.mine.query).toHaveBeenCalled());
		await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
		expect(document.querySelector(".acc-banner")).toBeNull();
	});

	it("sits at the top of every app frame", async () => {
		api.access.mine.query.mockResolvedValue(mine({ docker: "view" }));
		renderWith(
			<AppFrame
				app="docker"
				host={{
					kind: "window",
					visible: true,
					setImmersive: () => {},
					setBadge: () => {},
					back: () => {},
				}}
			>
				<p>the page</p>
			</AppFrame>,
		);
		// The splash that holds the place until the first answer is a status too: wait for the banner itself.
		const banner = (
			await screen.findByText(/View only from Tailscale/)
		).closest("[role=status]") as HTMLElement;
		expect(banner.nextElementSibling?.textContent).toBe("the page");
	});

	it("is axe clean", async () => {
		api.access.mine.query.mockResolvedValue(mine({ files: "view" }));
		const { container } = renderWith(<ViewOnlyBanner app="files" />);
		await screen.findByRole("status");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("a refused change that nobody handles", () => {
	/** A mutation that fails through the real link, as a call from any page does. */
	function refuse(message: string) {
		const link = refusalLink({} as never);
		const next = () =>
			observable<never, never>((observer) => {
				observer.error(trpcError(message, "FORBIDDEN") as never);
			});
		link({
			op: {
				type: "mutation",
				path: "stacks.deploy",
				id: 1,
				input: {},
				context: {},
				signal: null,
			},
			next,
		}).subscribe({ error: () => {} });
	}

	it("does not toast a sentence that the call site shows itself", async () => {
		const sentence = refusalMessage("docker", "tailscale", "view");
		renderWith(<p role="alert">{sentence}</p>);
		await screen.findByRole("alert");
		refuse(sentence);
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(document.querySelector(".toast")).toBeNull();
		expect(screen.getAllByText(sentence)).toHaveLength(1);
	});

	it("also hears a change refused on a plain HTTP route (an upload, an attachment), and toasts it", async () => {
		const original = window.fetch;
		window.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					error: refusalMessage("files", "tailscale", "view"),
				}),
				{ status: 403 },
			),
		);
		try {
			api.access.mine.query.mockResolvedValue(mine({ files: "view" }));
			renderWith(<p>desktop</p>);
			await screen.findByText("desktop");
			await window.fetch("/api/files/upload?dir=/tmp", { method: "PUT" });
			expect(
				await screen.findByText(
					"Files is view only from Tailscale. Changes need your LAN.",
				),
			).toBeTruthy();
		} finally {
			cleanup();
			window.fetch = original;
		}
	});

	it("shows the server's sentence as a toast and looks at the network's levels again, and opens no dialog", async () => {
		renderWith(<p>desktop</p>);
		await screen.findByText("desktop");
		const before = api.access.mine.query.mock.calls.length;
		refuse(refusalMessage("docker", "tailscale", "view"));
		expect(
			await screen.findByText(
				"Docker is view only from Tailscale. Changes need your LAN.",
			),
		).toBeTruthy();
		await waitFor(() =>
			expect(api.access.mine.query.mock.calls.length).toBeGreaterThan(before),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("never asks for a code: a hidden app is a toast too", async () => {
		renderWith(<p>desktop</p>);
		await screen.findByText("desktop");
		refuse(refusalMessage("docker", "internet", "hidden"));
		expect(
			await screen.findByText("Docker is not available from the Internet."),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("the provider", () => {
	it("renders nothing until the server has answered, and everything when it cannot", async () => {
		api.access.mine.query.mockRejectedValue(new Error("unavailable"));
		renderWith(<p>desktop</p>);
		expect(await screen.findByText("desktop")).toBeTruthy();
	});
});

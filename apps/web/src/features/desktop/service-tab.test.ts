import type { ServiceApp } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openServiceInTab } from "./service-tab";

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: { desktop: { services: { open: { mutate: mocks.open } } } },
}));

const service = (auth: ServiceApp["auth"]): ServiceApp => ({
	routeId: "aaaaaaaaaaaa",
	label: "nas",
	title: "NAS",
	origin: "https://nas.lab.example.test",
	owner: { kind: "app", name: "NAS" },
	auth,
	frame: "ok",
	checkedAt: null,
});
const TICKET =
	"https://nas.lab.example.test/.well-known/neo-desktop/enter?t=abc&next=%2F";

let opened: ReturnType<typeof vi.fn>;
beforeEach(() => {
	mocks.open.mockReset();
	opened = vi.fn();
	vi.stubGlobal("open", opened);
});
afterEach(() => vi.unstubAllGlobals());

describe("openServiceInTab: Open in Browser tab", () => {
	it("a desktop-only app (auth neod) gets a one-time ticket, and the tab opens on its URL with no handle on the panel", async () => {
		mocks.open.mockResolvedValue({ url: TICKET, expiresAt: 1 });
		await openServiceInTab(service("neo"));
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/",
		});
		expect(opened).toHaveBeenCalledWith(
			TICKET,
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("an app behind neod's sign-in gets a ticket too: the desktop's sign-in carries over", async () => {
		mocks.open.mockResolvedValue({ url: TICKET, expiresAt: 1 });
		await openServiceInTab(service("login"));
		expect(mocks.open).toHaveBeenCalledWith({
			routeId: "aaaaaaaaaaaa",
			next: "/",
		});
		expect(opened).toHaveBeenCalledWith(
			TICKET,
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("an app open to everyone opens at its plain gateway address, without a ticket", async () => {
		await openServiceInTab(service("none"));
		expect(mocks.open).not.toHaveBeenCalled();
		expect(opened).toHaveBeenCalledWith(
			"https://nas.lab.example.test/",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("a refused ticket opens nothing and carries the server's message", async () => {
		mocks.open.mockRejectedValue(
			new Error("Close the plain HTTP address first (Settings > Network)"),
		);
		await expect(openServiceInTab(service("neo"))).rejects.toThrow(
			"Close the plain HTTP address first",
		);
		expect(opened).not.toHaveBeenCalled();
	});

	it("a ticket URL that is not the app's own enter address is never opened", async () => {
		for (const url of [
			"https://evil.example/.well-known/neo-desktop/enter?t=x",
			"https://nas.lab.example.test/other?t=x",
			"not a url",
		]) {
			mocks.open.mockResolvedValue({ url, expiresAt: 1 });
			await expect(openServiceInTab(service("neo"))).rejects.toThrow();
		}
		expect(opened).not.toHaveBeenCalled();
	});
});

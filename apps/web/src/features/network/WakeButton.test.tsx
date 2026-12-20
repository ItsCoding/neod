import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { device, gamingPc } from "./fixtures";
import { makeApi, renderNet } from "./test-utils";
import { afterText, WakeButton, wakeText } from "./WakeButton";

const api = vi.hoisted(() => ({}) as ReturnType<typeof makeApi>);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const state = (
	over: Partial<{
		state: string;
		sentAt: number | null;
		answeredAfterMs: number | null;
	}> = {},
) => ({ state: "idle", sentAt: null, answeredAfterMs: null, ...over });

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.lan.wakeState.query.mockResolvedValue(state());
});

const wakeButton = () =>
	screen.findByRole("button", { name: "Wake Gaming PC" });

describe("afterText and wakeText", () => {
	it("writes seconds, then minutes", () => {
		expect(afterText(23_400)).toBe("23 s");
		expect(afterText(60_000)).toBe("1 min");
		expect(afterText(65_000)).toBe("1 min 5 s");
	});

	it("has a sentence for each state and none for idle", () => {
		const s = (v: string, ms: number | null = null) =>
			wakeText({ state: v, sentAt: 1, answeredAfterMs: ms } as never);
		expect(s("idle")).toBeNull();
		expect(s("waiting")).toBe("Waiting for an answer…");
		expect(s("awake", 23_000)).toBe("Awake after 23 s");
		expect(s("noAnswer")).toBe("No answer after 2 minutes");
		expect(s("sent")).toMatch(/packet sent/);
		// the device came up, but neo had no address to time it
		expect(
			wakeText({ state: "sent", sentAt: 1, answeredAfterMs: null }, true),
		).toBe("Awake");
	});
});

describe("the Wake button", () => {
	it("goes from idle to waiting to awake", async () => {
		api.lan.wake.mutate.mockImplementation(async () => {
			api.lan.wakeState.query.mockResolvedValue(
				state({ state: "waiting", sentAt: 1 }),
			);
			return { status: "sent" };
		});
		renderNet(<WakeButton device={gamingPc()} />);
		await userEvent.click(await wakeButton());
		expect(api.lan.wake.mutate).toHaveBeenCalledWith({
			mac: "00:11:22:00:00:01",
		});
		expect(await screen.findByText("Waiting for an answer…")).toBeTruthy();
		// no second packet while it waits
		expect(screen.queryByRole("button", { name: /Wake/ })).toBeNull();
		api.lan.wakeState.query.mockResolvedValue(
			state({ state: "awake", sentAt: 1, answeredAfterMs: 23_000 }),
		);
		// the page asks again every second while it waits
		expect(
			await screen.findByText("Awake after 23 s", {}, { timeout: 3000 }),
		).toBeTruthy();
	});

	it("says when nobody answered, and offers another try", async () => {
		api.lan.wakeState.query.mockResolvedValue(
			state({ state: "noAnswer", sentAt: 1 }),
		);
		renderNet(<WakeButton device={gamingPc()} />);
		expect(await screen.findByText("No answer after 2 minutes")).toBeTruthy();
		expect(await wakeButton()).toBeTruthy();
	});

	it("says when the packet went out and nothing can tell whether it worked", async () => {
		api.lan.wakeState.query.mockResolvedValue(
			state({ state: "sent", sentAt: 1 }),
		);
		renderNet(<WakeButton device={gamingPc()} />);
		expect(await screen.findByText(/Wake-up packet sent/)).toBeTruthy();
	});

	it("toasts when the device was online already", async () => {
		api.lan.wake.mutate.mockResolvedValue({ status: "alreadyOnline" });
		renderNet(<WakeButton device={gamingPc()} />);
		await userEvent.click(await wakeButton());
		expect(await screen.findByText("Gaming PC is already online")).toBeTruthy();
	});

	it("shows the server's refusal as a toast", async () => {
		api.lan.wake.mutate.mockRejectedValue(
			trpcError("That device was woken a moment ago.", "CONFLICT"),
		);
		renderNet(<WakeButton device={gamingPc()} />);
		await userEvent.click(await wakeButton());
		expect(
			await screen.findByText("That device was woken a moment ago."),
		).toBeTruthy();
	});

	it("is not there for a device that is online", async () => {
		const { container } = renderNet(
			<WakeButton device={device({ displayName: "Laptop" })} />,
		);
		await waitFor(() => expect(api.lan.wakeState.query).toHaveBeenCalled());
		expect(container.querySelector(".net-wake")).toBeNull();
	});

	it("keeps saying 'Awake after' for a device that has come up", async () => {
		api.lan.wakeState.query.mockResolvedValue(
			state({ state: "awake", sentAt: 1, answeredAfterMs: 23_000 }),
		);
		renderNet(<WakeButton device={{ ...gamingPc(), online: true }} />);
		expect(await screen.findByText("Awake after 23 s")).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});
});

describe("for a neod machine", () => {
	const vm = () =>
		device({
			mac: "52:54:00:aa:00:01",
			displayName: "Windows 11",
			online: false,
			vm: { name: "win11" },
		});

	it("offers Start through the Machines power call, not a magic packet", async () => {
		api.machines.power.mutate.mockResolvedValue(undefined);
		renderNet(<WakeButton device={vm()} />);
		expect(screen.queryByRole("button", { name: /Wake/ })).toBeNull();
		await userEvent.click(
			await screen.findByRole("button", { name: "Start Windows 11" }),
		);
		expect(api.machines.power.mutate).toHaveBeenCalledWith({
			name: "win11",
			action: "start",
			opId: expect.any(String),
		});
		expect(api.lan.wake.mutate).not.toHaveBeenCalled();
	});

	it("offers nothing for a machine that is running", () => {
		const { container } = renderNet(
			<WakeButton device={{ ...vm(), online: true }} />,
		);
		expect(container.querySelector("button")).toBeNull();
	});
});

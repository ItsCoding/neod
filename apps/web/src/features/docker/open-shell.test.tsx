import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { shellTargetOf, useOpenShell } from "./open-shell";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	go: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { terminal: { sessions: { create: { mutate: mocks.create } } } },
}));
vi.mock("@/components/shell/nav", () => ({ useGo: () => mocks.go }));
vi.mock("@/components/ui/toast", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/ui/toast")>()),
	useToast: () => mocks.toast,
}));

const FULL_ID = `1a2b3c4d5e6f${"0".repeat(52)}`;

beforeEach(() => {
	mocks.create.mockReset();
	mocks.go.mockReset();
	mocks.toast.mockReset();
});

const wrapper = ({ children }: { children: ReactNode }) => (
	<ToastProvider>{children}</ToastProvider>
);

describe("Open shell", () => {
	it("a container's target is the 12 characters of its id", () => {
		expect(shellTargetOf(FULL_ID)).toBe("1a2b3c4d5e6f");
		expect(shellTargetOf("1a2b3c4d5e6f")).toBe("1a2b3c4d5e6f");
	});

	it("starts a session in the container, named like it, and opens the terminal on it", async () => {
		mocks.create.mockResolvedValue({ id: "abc1234567" });
		const { result } = renderHook(() => useOpenShell(), { wrapper });
		await result.current({ id: FULL_ID, name: "webapp-web-1" });
		expect(mocks.create).toHaveBeenCalledWith({
			target: "1a2b3c4d5e6f",
			name: "webapp-web-1",
		});
		expect(mocks.go).toHaveBeenCalledWith("/terminal/abc1234567");
		expect(mocks.toast).not.toHaveBeenCalled();
	});

	it("says why it could not, and opens nothing", async () => {
		mocks.create.mockRejectedValue(new Error("webapp-web-1 is not running"));
		const { result } = renderHook(() => useOpenShell(), { wrapper });
		await result.current({ id: FULL_ID, name: "webapp-web-1" });
		expect(mocks.go).not.toHaveBeenCalled();
		expect(mocks.toast).toHaveBeenCalledWith("webapp-web-1 is not running", {
			kind: "error",
		});
	});
});

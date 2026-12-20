import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { QuickPower, usePowerControl } from "./PowerButtons";
import { machine } from "./test-fixtures";

const power = vi.hoisted(() => vi.fn());
vi.mock("@/features/machines/useMachines", () => ({ usePower: () => power }));

const RUNNING = machine({ name: "dev", state: "running" });

function Harness() {
	const { request, dialog } = usePowerControl();
	return (
		<>
			<QuickPower machine={RUNNING} request={request} />
			{dialog}
		</>
	);
}

beforeEach(() => power.mockReset().mockResolvedValue(undefined));

describe("QuickPower Shut down", () => {
	it("runs at once with a mouse", async () => {
		mockViewport(true);
		render(<Harness />);
		await userEvent.click(
			screen.getByRole("button", { name: "Shut down dev" }),
		);
		expect(power).toHaveBeenCalledWith("dev", "shutdown");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("asks first on a touch screen, then shuts down", async () => {
		mockViewport(false, { touch: true });
		render(<Harness />);
		await userEvent.click(
			screen.getByRole("button", { name: "Shut down dev" }),
		);
		expect(power).not.toHaveBeenCalled();
		await userEvent.click(
			await screen.findByRole("button", { name: "Shut down machine" }),
		);
		await waitFor(() =>
			expect(power).toHaveBeenCalledWith("dev", "shutdown", { inline: true }),
		);
	});
});

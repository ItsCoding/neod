import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JELLYFIN_DETAIL } from "../test-fixtures";
import { ResourceCharts } from "./ResourceCharts";

afterEach(() => vi.restoreAllMocks());

describe("ResourceCharts", () => {
	it("a series shorter than a second has no axis labels, no duplicate keys and no one-option range", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		render(<ResourceCharts stack={JELLYFIN_DETAIL} />);
		// The first two samples come within milliseconds of each other: the three labels would all read "now".
		expect(screen.queryByText("now")).toBeNull();
		expect(screen.queryByRole("group", { name: "Time range" })).toBeNull();
		expect(
			screen.getByLabelText(`CPU usage of ${JELLYFIN_DETAIL.name}`),
		).toBeTruthy();
		expect(
			error.mock.calls.filter((call) => String(call[0]).includes("same key")),
		).toEqual([]);
	});
});

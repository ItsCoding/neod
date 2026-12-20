import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";

describe("/kit", () => {
	it("is public and loads the component gallery when opened", async () => {
		mockViewport(true);
		renderApp("/kit");

		expect(
			await screen.findByRole("heading", { name: "Components" }),
		).toBeTruthy();
	});
});

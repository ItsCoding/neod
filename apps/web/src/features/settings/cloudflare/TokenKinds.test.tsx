import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ACCOUNT_TOKENS_URL, TokenKinds, USER_TOKENS_URL } from "./TokenKinds";

describe("TokenKinds", () => {
	test("links the user token page and the account token page, and says nothing is unsupported", () => {
		const { container } = render(
			<p>
				<TokenKinds />
			</p>,
		);
		expect(
			screen
				.getByRole("link", { name: /user token \(My Profile > API Tokens\)/ })
				.getAttribute("href"),
		).toBe(USER_TOKENS_URL);
		expect(
			screen
				.getByRole("link", {
					name: /account token \(Manage account > Account API tokens\)/,
				})
				.getAttribute("href"),
		).toBe(ACCOUNT_TOKENS_URL);
		expect(container.textContent).not.toMatch(/not supported/i);
	});
});

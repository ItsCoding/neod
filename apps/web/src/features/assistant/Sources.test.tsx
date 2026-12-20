import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { domainOf, Sources, sourcesOf } from "./Sources";

describe("the sources of an answer", () => {
	it("are the stored citations, in order, with the domain and without a page twice", () => {
		expect(
			sourcesOf([
				{ type: "text", text: "x" },
				{
					type: "source-url",
					url: "https://www.nginx.org/en/CHANGES",
					title: "nginx changes",
				},
				{ type: "source-url", url: "https://example.org/a" },
				{ type: "source-url", url: "https://www.nginx.org/en/CHANGES" },
			]),
		).toEqual([
			{
				url: "https://www.nginx.org/en/CHANGES",
				title: "nginx changes",
				domain: "nginx.org",
				link: true,
			},
			{
				url: "https://example.org/a",
				title: "",
				domain: "example.org",
				link: true,
			},
		]);
	});

	it("never make a link of an address that is not https", () => {
		expect(
			sourcesOf([
				{ type: "source-url", url: "javascript:alert(1)" },
				{ type: "source-url", url: "data:text/html,x" },
				{ type: "source-url", url: "not a url" },
				{ type: "source-url", url: "ftp://example.org/" },
				{ type: "source-url", url: 7 },
			]),
		).toEqual([]);
		expect(domainOf("ftp://example.org/")).toBeNull();
		expect(domainOf("http://example.org:8080/x")).toBe("example.org");
		// An http page is cited, but not as a link.
		expect(
			sourcesOf([{ type: "source-url", url: "http://example.org/plain" }]),
		).toEqual([
			{
				url: "http://example.org/plain",
				title: "",
				domain: "example.org",
				link: false,
			},
		]);
	});

	it("draw numbered links that open elsewhere and carry no opener", () => {
		render(
			<Sources
				sources={[
					{
						url: "https://example.org/a",
						title: "A page",
						domain: "example.org",
						link: true,
					},
					{
						url: "https://nginx.org/",
						title: "",
						domain: "nginx.org",
						link: true,
					},
				]}
			/>,
		);
		const list = screen.getByRole("list", { name: "Sources" });
		const links = within(list).getAllByRole("link");
		expect(links.map((l) => l.textContent)).toEqual([
			"1example.org",
			"2nginx.org",
		]);
		for (const link of links) {
			expect(link.getAttribute("rel")).toBe("noopener noreferrer");
			expect(link.getAttribute("target")).toBe("_blank");
		}
		expect(links[0]?.getAttribute("href")).toBe("https://example.org/a");
	});

	it("draw an http source as text with its domain, not as a link", () => {
		render(
			<Sources
				sources={[
					{
						url: "http://old.example.org/page",
						title: "Old page",
						domain: "old.example.org",
						link: false,
					},
					{
						url: "https://nginx.org/",
						title: "",
						domain: "nginx.org",
						link: true,
					},
				]}
			/>,
		);
		const list = screen.getByRole("list", { name: "Sources" });
		const links = within(list).getAllByRole("link");
		expect(links.map((l) => l.textContent)).toEqual(["2nginx.org"]);
		expect(list.textContent).toContain("1old.example.org");
		expect(list.querySelector('[href^="http:"]')).toBeNull();
	});

	it("draw nothing without a source", () => {
		const { container } = render(<Sources sources={[]} />);
		expect(container.firstChild).toBeNull();
	});
});

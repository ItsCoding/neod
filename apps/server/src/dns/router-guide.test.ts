import { describe, expect, test } from "vitest";
import { type GuideContext, routerGuide } from "./router-guide.js";

const ctx: GuideContext = {
	zone: "lab.example.test",
	lanIp: "192.168.1.5",
	routerIp: "192.168.1.1",
};

const text = (kind: "unifi" | "generic", c = ctx) =>
	routerGuide(kind, c)
		.map((s) =>
			[s.title, s.body, s.caution ?? "", ...s.values.map((v) => v.value)].join(
				"\n",
			),
		)
		.join("\n");

describe("router guide", () => {
	test("the unifi page fills zone, lan ip and router ip", () => {
		const steps = routerGuide("unifi", ctx);
		const all = text("unifi");
		expect(all).toContain("Forward Domain");
		expect(all).toContain("lab.example.test");
		expect(all).toContain("192.168.1.5");
		expect(all).toContain("192.168.1.1");
		const values = steps.flatMap((s) => s.values);
		expect(values).toContainEqual({
			label: "Domain",
			value: "lab.example.test",
		});
		expect(values).toContainEqual({
			label: "Server (this host)",
			value: "192.168.1.5",
		});
		expect(values).toContainEqual({ label: "Router", value: "192.168.1.1" });
	});

	test("the unifi page warns about the network domain name, ad blocking and content filtering", () => {
		const all = text("unifi");
		expect(all).toContain("Domain Name");
		expect(all).toContain("Ad Blocking");
		expect(all).toContain("Content Filtering");
		expect(all).toContain("DNS Shield");
		expect(all).toContain("rebind");
	});

	test("menu paths are marked as release dependent", () => {
		expect(text("unifi")).toContain("check on your release");
	});

	test("the unifi page states the single point of failure and the random second server", () => {
		const steps = routerGuide("unifi", ctx);
		expect(steps.some((s) => s.caution?.includes("at random"))).toBe(true);
		expect(steps.some((s) => s.caution?.includes("host is off"))).toBe(true);
	});

	test.each(["unifi", "generic"] as const)(
		"the %s page warns that the router's own private names stop resolving through neod",
		(kind) => {
			const steps = routerGuide(kind, ctx).filter((s) =>
				s.title.toLowerCase().includes("dns server"),
			);
			expect(steps.length).toBeGreaterThan(0);
			for (const step of steps)
				expect(step.caution).toContain("no longer resolve");
		},
	);

	test("the generic page has the rebind exception and the conditional forwarding", () => {
		const all = text("generic");
		expect(all).toContain("conditional forwarding");
		expect(all).toContain("rebind");
		expect(all).toContain("lab.example.test");
		expect(all).toContain("single point of failure");
	});

	test("an unknown router address is said in words, not as 'null'", () => {
		for (const kind of ["unifi", "generic"] as const) {
			const all = text(kind, { ...ctx, routerIp: null });
			expect(all).not.toContain("null");
			expect(all).toContain("your router's address");
		}
	});

	test("values are copyable and contain no markup", () => {
		for (const kind of ["unifi", "generic"] as const)
			for (const step of routerGuide(kind, ctx)) {
				for (const v of step.values) expect(v.value).not.toMatch(/</);
				expect(step.title).not.toMatch(/</);
				expect(step.body).not.toMatch(/</);
			}
	});

	test("the first page is UniFi's preferred step", () => {
		expect(routerGuide("unifi", ctx)[0]?.title).toContain("Forward the zone");
	});
});

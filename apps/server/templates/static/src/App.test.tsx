import { renderToString } from "react-dom/server";
import { expect, test } from "vitest";
import { App } from "./App";

test("the app renders its heading and the counter", () => {
	const html = renderToString(<App />);
	expect(html).toContain("Hello from your app");
	expect(html).toContain("Clicked 0 times");
});

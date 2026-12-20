import { renderToString } from "react-dom/server";
import { expect, test } from "vitest";
import { App } from "./App";

test("the app renders its heading and waits for the API", () => {
	const html = renderToString(<App />);
	expect(html).toContain("Hello from your app");
	expect(html).toContain("Waiting for the API");
});

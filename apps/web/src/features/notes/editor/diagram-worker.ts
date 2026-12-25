// Mermaid draws in a worker: a drawing that does not end can be ended with it, and the page stays usable meanwhile. It has
// no document to touch, and the panel's content security policy holds for it as for the page.
import mermaid from "mermaid";

type Ask = { id: number; text: string; theme: "light" | "dark" };

const scope = self as unknown as {
	onmessage: ((event: MessageEvent<Ask>) => void) | null;
	postMessage(message: unknown): void;
};

function configure(theme: Ask["theme"]) {
	mermaid.initialize({
		startOnLoad: false,
		securityLevel: "strict",
		theme: theme === "dark" ? "dark" : "default",
		// A picture cannot use the fonts of the page.
		fontFamily: "sans-serif",
		maxTextSize: 20_000,
		maxEdges: 500,
	});
}

scope.onmessage = async ({ data: { id, text, theme } }) => {
	try {
		configure(theme);
		const made = await mermaid.render(`neo-diagram-${id}`, text);
		scope.postMessage({ id, svg: made.svg, width: made.width });
	} catch (error) {
		const fault = error as {
			line?: unknown;
			shortMessage?: unknown;
			message?: unknown;
		};
		const said = String(fault.shortMessage ?? fault.message ?? "")
			.split("\n")[0]
			?.slice(0, 200);
		// A kind of diagram is a part of its own, fetched when first drawn (each browser words the failure its way).
		if (
			/dynamically imported module|module script failed/i.test(
				String(fault.message),
			)
		) {
			scope.postMessage({ id, notLoaded: true });
			return;
		}
		scope.postMessage({
			id,
			error: said || "The drawing could not be made.",
			line: typeof fault.line === "number" ? fault.line : undefined,
		});
	}
};
scope.postMessage({ ready: true });

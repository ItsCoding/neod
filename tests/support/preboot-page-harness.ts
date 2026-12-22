import { runInNewContext } from "node:vm";

// Runs the script of a lock page (apps/server/src/statelock/page.ts) in a stand-in browser: a field takes at most its `maxlength` characters (as a
// browser does for typing and pasting), the form is submitted, and what the page would send to the server is returned. Tests use it to feed a page
// the text that the shell printed, so that the page and the shell cannot drift apart.

interface Field {
	value: string;
	disabled: boolean;
	textContent: string;
	className: string;
	pw2?: Field;
	handlers: Record<string, (e: { preventDefault(): void }) => void>;
	addEventListener(type: string, fn: Field["handlers"][string]): void;
}

const field = (): Field => {
	const f: Field = {
		value: "",
		disabled: false,
		textContent: "",
		className: "",
		handlers: {},
		addEventListener(type, fn) {
			f.handlers[type] = fn;
		},
	};
	return f;
};

/** The `maxlength` of the input with this id, or null when it has none. */
export function maxLengthOf(html: string, id: string): number | null {
	const tag = new RegExp(`<input\\b[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0];
	const n = tag ? /\bmaxlength="(\d+)"/.exec(tag)?.[1] : undefined;
	return n === undefined ? null : Number(n);
}

export interface PageSubmit {
	/** The JSON body the page posted, or null when it posted nothing. */
	sent: Record<string, unknown> | null;
	/** The path it posted to. */
	path: string | null;
	/** What the page says in its message line. */
	message: string;
}

/** Types `typed` into the fields (cut at their `maxlength`), submits the form, returns what the page did. */
export function submitPage(
	html: string,
	typed: Record<string, string>,
): PageSubmit {
	const open = html.lastIndexOf("<script>");
	const close = html.lastIndexOf("</script>");
	const script = html.slice(open + "<script>".length, close);
	const els: Record<string, Field> = {};
	const get = (id: string) => {
		els[id] ??= field();
		return els[id] as Field;
	};
	const out: PageSubmit = { sent: null, path: null, message: "" };
	const never = new Promise<never>(() => {});
	runInNewContext(script, {
		document: { getElementById: get },
		fetch: (path: string, init?: { body?: string }) => {
			if (init?.body !== undefined) {
				out.path = path;
				out.sent = JSON.parse(init.body) as Record<string, unknown>;
			}
			return never;
		},
		location: { replace() {} },
		setTimeout() {},
		JSON,
	});
	for (const [id, text] of Object.entries(typed)) {
		const max = maxLengthOf(html, id);
		get(id).value = max === null ? text : text.slice(0, max);
	}
	get("f").handlers.submit?.({ preventDefault() {} });
	out.message = get("msg").textContent;
	return out;
}

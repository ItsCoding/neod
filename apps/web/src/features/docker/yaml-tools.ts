import {
	type Document,
	isMap,
	isScalar,
	LineCounter,
	parseDocument,
} from "yaml";

export type EditorIssue = {
	line: number;
	level: "error" | "warn";
	message: string;
};

export type OutlineEntry = {
	name: string;
	line: number;
	image?: string | null;
};
export type Outline = {
	services: OutlineEntry[];
	volumes: OutlineEntry[];
	secrets: OutlineEntry[];
	/** Line of the top-level `volumes:` / `secrets:` keys (for jumping when there are no entries). */
	top: { services: number; volumes: number; secrets: number };
};

const EMPTY_OUTLINE: Outline = {
	services: [],
	volumes: [],
	secrets: [],
	top: { services: 1, volumes: 1, secrets: 1 },
};

function lineOfNode(lc: LineCounter, node: unknown): number {
	const range = (node as { range?: [number, number, number] } | null)?.range;
	return range ? lc.linePos(range[0]).line : 1;
}

/** Parses once with positions; null when the text is not a YAML document at all. */
function parse(text: string): { doc: Document.Parsed; lc: LineCounter } {
	const lc = new LineCounter();
	const doc = parseDocument(text, { lineCounter: lc, prettyErrors: false });
	return { doc, lc };
}

/** Syntax errors of the YAML itself (the server's `compose config` adds the Compose-level ones). */
export function syntaxIssues(text: string): EditorIssue[] {
	if (text.trim() === "") return [];
	const { doc, lc } = parse(text);
	return doc.errors.slice(0, 20).map((error) => ({
		line: error.linePos?.[0]?.line ?? lc.linePos(error.pos[0]).line,
		level: "error" as const,
		message: error.message.split("\n")[0] ?? "Invalid YAML",
	}));
}

function entriesOf(
	doc: Document.Parsed,
	lc: LineCounter,
	key: string,
): { entries: OutlineEntry[]; line: number } {
	const root = doc.contents;
	if (!isMap(root)) return { entries: [], line: 1 };
	const pair = root.items.find((p) => isScalar(p.key) && p.key.value === key);
	if (!pair) return { entries: [], line: 1 };
	const line = lineOfNode(lc, pair.key);
	const value = pair.value;
	if (!isMap(value)) return { entries: [], line };
	const entries = value.items.map((p): OutlineEntry => {
		const name = isScalar(p.key) ? String(p.key.value) : "?";
		let image: string | null = null;
		if (isMap(p.value)) {
			const img = p.value.get("image", true);
			if (isScalar(img) && typeof img.value === "string") image = img.value;
		}
		return { name, line: lineOfNode(lc, p.key), image };
	});
	return { entries, line };
}

/** Services, volumes and secrets with their line numbers (the editor's outline). */
export function outlineOf(text: string): Outline {
	if (text.trim() === "") return EMPTY_OUTLINE;
	const { doc, lc } = parse(text);
	const services = entriesOf(doc, lc, "services");
	const volumes = entriesOf(doc, lc, "volumes");
	const secrets = entriesOf(doc, lc, "secrets");
	return {
		services: services.entries,
		volumes: volumes.entries,
		secrets: secrets.entries,
		top: {
			services: services.line,
			volumes: volumes.line,
			secrets: secrets.line,
		},
	};
}

/** Re-serialises the file with two-space indentation and no line folding. Comments and key order are kept. */
export function formatCompose(text: string): string {
	const doc = parseDocument(text);
	if (doc.errors.length > 0) return text;
	return doc.toString({ indent: 2, lineWidth: 0 });
}

/* ---- line diff ------------------------------------------------------------------------------------------------- */

export type DiffOp = {
	t: "=" | "+" | "-";
	text: string;
	a?: number;
	b?: number;
};

/** Line diff (LCS) with the common head and tail trimmed first. `a` and `b` are the 1-based line numbers. */
export function diffLines(before: string, after: string): DiffOp[] {
	const x = before === "" ? [] : before.split("\n");
	const y = after === "" ? [] : after.split("\n");
	let head = 0;
	while (head < x.length && head < y.length && x[head] === y[head]) head += 1;
	let tail = 0;
	while (
		tail < x.length - head &&
		tail < y.length - head &&
		x[x.length - 1 - tail] === y[y.length - 1 - tail]
	)
		tail += 1;
	const mx = x.slice(head, x.length - tail);
	const my = y.slice(head, y.length - tail);
	const ops: DiffOp[] = [];
	for (let i = 0; i < head; i += 1)
		ops.push({ t: "=", text: x[i] ?? "", a: i + 1, b: i + 1 });

	if (mx.length * my.length > 4_000_000) {
		// Too large for the table: show the middle as one removal and one addition.
		for (const [i, text] of mx.entries())
			ops.push({ t: "-", text, a: head + i + 1 });
		for (const [i, text] of my.entries())
			ops.push({ t: "+", text, b: head + i + 1 });
	} else {
		const n = mx.length;
		const m = my.length;
		const lcs: number[][] = Array.from({ length: n + 1 }, () =>
			new Array<number>(m + 1).fill(0),
		);
		for (let i = n - 1; i >= 0; i -= 1)
			for (let j = m - 1; j >= 0; j -= 1)
				(lcs[i] as number[])[j] =
					mx[i] === my[j]
						? ((lcs[i + 1] as number[])[j + 1] as number) + 1
						: Math.max(
								(lcs[i + 1] as number[])[j] as number,
								(lcs[i] as number[])[j + 1] as number,
							);
		let i = 0;
		let j = 0;
		while (i < n || j < m) {
			if (i < n && j < m && mx[i] === my[j]) {
				ops.push({
					t: "=",
					text: mx[i] ?? "",
					a: head + i + 1,
					b: head + j + 1,
				});
				i += 1;
				j += 1;
			} else if (
				j < m &&
				(i === n ||
					((lcs[i] as number[])[j + 1] as number) >
						((lcs[i + 1] as number[])[j] as number))
			) {
				ops.push({ t: "+", text: my[j] ?? "", b: head + j + 1 });
				j += 1;
			} else {
				ops.push({ t: "-", text: mx[i] ?? "", a: head + i + 1 });
				i += 1;
			}
		}
	}
	for (let k = 0; k < tail; k += 1) {
		const ai = x.length - tail + k;
		const bi = y.length - tail + k;
		ops.push({ t: "=", text: x[ai] ?? "", a: ai + 1, b: bi + 1 });
	}
	return ops;
}

export const diffStat = (ops: DiffOp[]) => ({
	add: ops.filter((o) => o.t === "+").length,
	del: ops.filter((o) => o.t === "-").length,
});

export type Hunk = { header: string; lines: DiffOp[] };

/** Groups a diff into hunks with `context` unchanged lines around each change. */
export function hunks(ops: DiffOp[], context = 3): Hunk[] {
	const changed = ops.map((o) => o.t !== "=");
	const keep = new Array<boolean>(ops.length).fill(false);
	changed.forEach((isChange, i) => {
		if (!isChange) return;
		for (
			let k = Math.max(0, i - context);
			k <= Math.min(ops.length - 1, i + context);
			k += 1
		)
			keep[k] = true;
	});
	const out: Hunk[] = [];
	let current: DiffOp[] | null = null;
	ops.forEach((op, i) => {
		if (!keep[i]) {
			current = null;
			return;
		}
		if (!current) {
			current = [];
			out.push({ header: "", lines: current });
		}
		current.push(op);
	});
	for (const hunk of out) {
		const first = hunk.lines.find((l) => l.a !== undefined);
		const oldCount = hunk.lines.filter((l) => l.t !== "+").length;
		const newCount = hunk.lines.filter((l) => l.t !== "-").length;
		const firstNew = hunk.lines.find((l) => l.b !== undefined);
		hunk.header = `@@ -${first?.a ?? 0},${oldCount} +${firstNew?.b ?? 0},${newCount} @@`;
	}
	return out;
}

/* ---- what a deploy would touch --------------------------------------------------------------------------------- */

export type ServiceChanges = {
	changed: string[];
	added: string[];
	removed: string[];
	same: string[];
	pulls: string[];
	/** volumes, networks or secrets at the top level differ */
	topChanged: boolean;
};

function servicesOf(text: string): Record<string, unknown> {
	const doc = parseDocument(text);
	if (doc.errors.length > 0) return {};
	const js = doc.toJS() as { services?: Record<string, unknown> } | null;
	return js?.services && typeof js.services === "object" ? js.services : {};
}

function topOf(text: string): string {
	const doc = parseDocument(text);
	if (doc.errors.length > 0) return "";
	const js = (doc.toJS() ?? {}) as Record<string, unknown>;
	return JSON.stringify([
		js.volumes ?? null,
		js.networks ?? null,
		js.secrets ?? null,
	]);
}

/** Per-service difference between two compose texts, to tell the owner which containers a deploy recreates. */
export function serviceChanges(before: string, after: string): ServiceChanges {
	const a = servicesOf(before);
	const b = servicesOf(after);
	const changed: string[] = [];
	const same: string[] = [];
	const pulls: string[] = [];
	for (const [name, def] of Object.entries(b)) {
		if (!(name in a)) continue;
		if (JSON.stringify(a[name]) === JSON.stringify(def)) same.push(name);
		else {
			changed.push(name);
			const oldImage = (a[name] as { image?: string } | undefined)?.image;
			const newImage = (def as { image?: string } | undefined)?.image;
			if (newImage && newImage !== oldImage) pulls.push(newImage);
		}
	}
	const added = Object.keys(b).filter((n) => !(n in a));
	for (const name of added) {
		const image = (b[name] as { image?: string } | undefined)?.image;
		if (image) pulls.push(image);
	}
	return {
		changed,
		added,
		removed: Object.keys(a).filter((n) => !(n in b)),
		same,
		pulls: [...new Set(pulls)],
		topChanged: topOf(before) !== topOf(after),
	};
}

/** The first service name in a compose text (the wizard suggests it as the stack name). */
export function firstServiceName(text: string): string | null {
	return outlineOf(text).services[0]?.name ?? null;
}

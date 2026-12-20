import clsx from "clsx";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { copyText } from "@/lib/hooks";

type Rule = [RegExp, string];
const SH: Rule[] = [
	[/#.*$/, "tok-c"],
	[/"[^"]*"|'[^']*'/, "tok-s"],
	[/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/, "tok-p"],
	[/(?<=\s)--?[A-Za-z][\w-]*/, "tok-n"],
	[/^\s*\$ /, "tok-c"],
	[
		/^\s*(?:sudo\s+)?(?:docker|git|ssh|systemctl|virsh|apt|curl|cd|ls|cat|nano|tail)\b/,
		"tok-k",
	],
];
const YAML: Rule[] = [
	[/#.*$/, "tok-c"],
	[/"[^"]*"|'[^']*'/, "tok-s"],
	[/\$\{[^}]*\}/, "tok-p"],
	[/^\s*(?:- )?[A-Za-z0-9_./-]+(?=:(?:\s|$))/, "tok-k"],
	[/\b(?:true|false|null|yes|no)\b/, "tok-n"],
	[/\b\d+(?:\.\d+)?\b/, "tok-n"],
];
const RULES: Record<string, Rule[]> = {
	yaml: YAML,
	yml: YAML,
	sh: SH,
	bash: SH,
	shell: SH,
	dockerfile: SH,
	env: [
		[/#.*$/, "tok-c"],
		[/^[A-Z_][A-Z0-9_]*(?==)/, "tok-k"],
		[/=.*$/, "tok-s"],
	],
	json: [
		[/"[^"]*"(?=\s*:)/, "tok-k"],
		[/"[^"]*"/, "tok-s"],
		[/\b(?:true|false|null)\b/, "tok-n"],
		[/-?\b\d+(?:\.\d+)?\b/, "tok-n"],
	],
};

/** Splits one line into plain text and `.tok-*` spans. */
export function highlight(line: string, lang: string): ReactNode[] {
	const rules = RULES[lang];
	if (!rules) return [line];
	const re = new RegExp(rules.map((r) => `(${r[0].source})`).join("|"), "g");
	const out: ReactNode[] = [];
	let last = 0;
	for (let m = re.exec(line); m; m = re.exec(line)) {
		if (m[0] === "") {
			re.lastIndex++;
			continue;
		}
		let k = 1;
		while (m[k] === undefined) k++;
		if (m.index > last) out.push(line.slice(last, m.index));
		out.push(
			<span key={m.index} className={(rules[k - 1] as Rule)[1]}>
				{m[0]}
			</span>,
		);
		last = m.index + m[0].length;
	}
	if (last < line.length) out.push(line.slice(last));
	return out;
}

export function CodeBlock({
	code,
	lang = "text",
	title,
	lines,
	copy = true,
	maxHeight,
}: {
	code: string;
	lang?: "yaml" | "sh" | "env" | "json" | "text";
	title?: string;
	/** Show line numbers. */
	lines?: boolean;
	copy?: boolean;
	maxHeight?: number;
}) {
	const [done, setDone] = useState(false);
	const rows = code.replace(/\n$/, "").split("\n");
	return (
		<div className={clsx("code", lines && "has-lines")}>
			<div className="code-h">
				<span>{title ?? <span className="lang">{lang}</span>}</span>
				{copy ? (
					<button
						type="button"
						className="btn btn-ghost btn-sm"
						onClick={async () => {
							await copyText(code);
							setDone(true);
							setTimeout(() => setDone(false), 1200);
						}}
					>
						<Icon name={done ? "check" : "copy"} size="sm" />
						{done ? "Copied" : "Copy"}
					</button>
				) : null}
			</div>
			{/* biome-ignore lint/a11y/useSemanticElements: the pre itself is the scrolling region */}
			<pre
				// biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code must be reachable by keyboard
				tabIndex={0}
				role="region"
				aria-label={title ?? `${lang} code`}
				style={maxHeight ? { maxHeight } : undefined}
			>
				<code>
					{rows.map((row, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity
						<span className="l" key={i}>
							{lines ? <span className="ln">{i + 1}</span> : null}
							{highlight(row, lang)}
						</span>
					))}
				</code>
			</pre>
		</div>
	);
}

import { CutFolded, InputBody, isCut } from "./more";
import type { CardProps, CardSpec } from "./registry";

function json(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/** The result text of a call as plain folded text (nothing when there is none). */
export function ResultText({ item }: CardProps) {
	const result = item.result?.text;
	return result ? (
		<CutFolded
			text={result}
			cut={isCut(result)}
			src={item.result?.src}
			itemId={item.id}
			field="result"
		/>
	) : null;
}

/** Input as collapsed JSON and the result text: the body of every card that has no better layout. */
export function GenericBody({ item, live }: CardProps) {
	return (
		<>
			{item.input !== undefined && item.input !== null ? (
				<details className="cv-json">
					<summary>input</summary>
					<InputBody json={json(item.input)} src={item.src} itemId={item.id} />
				</details>
			) : null}
			<ResultText item={item} live={live} />
		</>
	);
}

export const GENERIC: CardSpec = {
	verb: "Tool",
	target: (item) =>
		item.orphan ? "result without a call" : item.name || "tool",
	result: () => null,
	Body: GenericBody,
};

/** `mcp__<server>__<tool>` as `<server> · <tool>`. */
export function mcpTarget(name: string): string {
	const parts = name.split("__");
	const server = parts[1] ?? "";
	const tool = parts.slice(2).join("__");
	return tool ? `${server} · ${tool}` : name;
}

export const MCP: CardSpec = {
	verb: "MCP",
	icon: "plug",
	target: (item) => mcpTarget(item.name),
	result: () => null,
	Body: GenericBody,
};

// Defensive readers of a tool call's `input`: it is untrusted JSON of any shape, so a card never indexes it directly.

const record = (input: unknown): Record<string, unknown> | undefined =>
	typeof input === "object" && input !== null && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: undefined;

export function text(input: unknown, key: string): string | undefined {
	const value = record(input)?.[key];
	return typeof value === "string" ? value : undefined;
}

export function num(input: unknown, key: string): number | undefined {
	const value = record(input)?.[key];
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function list(input: unknown, key: string): unknown[] | undefined {
	const value = record(input)?.[key];
	return Array.isArray(value) ? value : undefined;
}

export function flag(input: unknown, key: string): boolean {
	return record(input)?.[key] === true;
}

/** Builds a script's texts into it where it says `__TEXTS__`. */
export const withTexts = (source: string, texts: object): string =>
	source.replace("__TEXTS__", () => JSON.stringify(texts));

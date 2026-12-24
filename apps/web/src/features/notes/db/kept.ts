// What was typed into a cell and is not saved, kept for as long as this window is open: an editor that had to go without
// saving (the page was left, the connection was down) finds it again.

const kept = new Map<string, string>();

export const readTyped = (key: string): string | undefined => kept.get(key);
export const keepTyped = (key: string, text: string): void => {
	kept.set(key, text);
};
export const forgetTyped = (key: string): void => {
	kept.delete(key);
};
export const forgetAllTyped = (): void => kept.clear();

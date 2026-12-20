export type ViewChoice = "chat" | "terminal";

const key = (terminalId: string) => `neo.terminal.view.${terminalId}`;

/** The view the owner last chose for this terminal session on this device; the terminal when nothing is stored. Never throws. */
export function readViewChoice(terminalId: string): ViewChoice {
	try {
		return localStorage.getItem(key(terminalId)) === "chat"
			? "chat"
			: "terminal";
	} catch {
		return "terminal";
	}
}

export function writeViewChoice(terminalId: string, choice: ViewChoice): void {
	try {
		localStorage.setItem(key(terminalId), choice);
	} catch {
		// a blocked storage only means the choice is not remembered
	}
}

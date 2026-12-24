import { createContext } from "react";

/**
 * How the places of a Files window lead to its machines and their disks. Provided by the Files page; a list of places
 * outside it (a stack's Files tab, the Terminal's panel) has no Machines group.
 */
export const MachinesPlaceContext = createContext<{
	/** The machine the address names, if it names one. */
	name: string | undefined;
	/** The disk of it on screen. */
	disk: string | undefined;
	/** The address of a machine's files, or of one of its disks. */
	hrefOf: (name: string, disk?: string) => string;
	open: (name: string, disk?: string) => void;
	/**
	 * Starts the browser over at the machine the address names: the files on screen were opened for another machine of
	 * that name (it was deleted and made again, or renamed). Asks first about unsaved text and running uploads.
	 */
	again: (name: string) => void;
} | null>(null);

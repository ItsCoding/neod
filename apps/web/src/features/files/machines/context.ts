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
} | null>(null);

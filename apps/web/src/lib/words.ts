/**
 * The words of owner-facing text (design rule 8), so that every app says the same thing. The product is hardware-neutral: it
 * never says "NUC", and a machine is not a "VM" to the owner.
 */

/** The computer neo runs on. "the host", never "the NUC". */
export const HOST_NOUN = "host";
/** A virtual computer the owner runs on the host. "machine", never "VM". */
export const MACHINE_NOUN = "machine";
export const MACHINES_NOUN = "machines";
/** What other people type to reach an app: "public address", outside the Cloudflare page never "hostname", "URL" or "name". */
export const PUBLIC_ADDRESS_NOUN = "public address";
/** The button of a failed load. */
export const TRY_AGAIN = "Try again";
/** Between places in a path: "Settings › Network". */
export const PLACE_SEPARATOR = "›";

/** "Settings › Network › Tailscale". */
export const place = (...parts: string[]) => parts.join(` ${PLACE_SEPARATOR} `);

/** A button or menu label is a verb plus its object: "Delete machine", "Revoke token". */
export const verbObject = (verb: string, object: string) => `${verb} ${object}`;

/** "New X" opens a flow that creates; "Add X" registers something that already exists. */
export const newThing = (object: string) => `New ${object}`;
export const addThing = (object: string) => `Add ${object}`;

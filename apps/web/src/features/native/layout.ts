/** Which shell a device gets lives in lib/hooks (the UI primitives need it too); the native shell's other sizes are here. */
export { PHONE_QUERY, usePhoneDevice } from "@/lib/hooks";

/** An app frame narrower than this is compact: the phone layout (no sidebar, root pill tabs, cards). */
export const COMPACT_BELOW = 640;

/** A window wider than this starts with its sidebar open (spec 5). */
export const SIDEBAR_OPEN_ABOVE = 820;

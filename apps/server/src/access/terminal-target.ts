/**
 * What a terminal target name says about the app it is judged as, before anything is asked of Docker: one rule for the tRPC map
 * (`map.ts`) and for the websocket and paste routes (`terminalAppOf` in `container-risk.ts`), so they cannot drift apart.
 */

/** The id of a box (`BoxId` of the shared package): `box-` and eight lower case hex digits, nothing more. */
const BOX_TARGET = /^box-[0-9a-f]{8}$/;

/** Whether a target names a box (the one pattern, shared with the map, the routes and the paste check). */
export const isBoxTarget = (target: string): boolean => BOX_TARGET.test(target);

/**
 * `hostTerminal` for the host, no target, and a box (its login user has sudo, like the host's), `shells` for any other plain name
 * (a machine or a saved server, `srv-…`), `null` for what only Docker can tell (a container id: the host's terminal, or `shells` for a proven dev container).
 */
export function terminalAppOfName(
	target: string | undefined,
): "hostTerminal" | "shells" | null {
	if (target === undefined || target === "" || target === "host")
		return "hostTerminal";
	if (isBoxTarget(target)) return "hostTerminal";
	if (/^[a-f0-9]{12,64}$/.test(target)) return null;
	return "shells";
}

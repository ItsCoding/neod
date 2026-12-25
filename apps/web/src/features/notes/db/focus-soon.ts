/** The window a panel or question lay over stays inert until the shell has drawn again, which can be a few tasks later. */
const TRIES = 40;

/** Gives the focus to what `find` answers, once it can take it. */
export function focusSoon(
	find: () => HTMLElement | null | undefined,
	tries = TRIES,
): void {
	setTimeout(() => {
		const element = find();
		if (element?.closest("[inert]") && tries > 0) focusSoon(find, tries - 1);
		else element?.focus();
	}, 0);
}

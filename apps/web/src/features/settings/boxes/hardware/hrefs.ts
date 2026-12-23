/** The addresses of the pages of the hardware check (see `settings/pages.tsx`). */
export const checkHref = (box: string) => `/settings/boxes/check/${box}`;
export const resultHref = (id: string) => `/settings/boxes/result/${id}`;
export const compareHref = (a: string, b: string) =>
	`/settings/boxes/compare/${a}/${b}`;

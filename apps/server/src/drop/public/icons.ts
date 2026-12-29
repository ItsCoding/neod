// The icons of the guest pages, as parts of the style sheet: a mask of an SVG the sheet carries itself, so no page and no
// script builds any markup for them and nothing is fetched from outside. The shapes are those of Lucide (ISC), which the
// panel uses too.

const PATHS = {
	download:
		"<path d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/><path d='m7 10 5 5 5-5'/><path d='M12 15V3'/>",
	upload:
		"<path d='M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'/><path d='m17 8-5-5-5 5'/><path d='M12 3v12'/>",
	plus: "<path d='M5 12h14'/><path d='M12 5v14'/>",
	copy: "<rect x='8' y='8' width='14' height='14' rx='2'/><path d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/>",
	send: "<path d='m22 2-7 20-4-9-9-4Z'/><path d='M22 2 11 13'/>",
	users:
		"<path d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M22 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/>",
	lock: "<rect width='18' height='11' x='3' y='11' rx='2'/><path d='M7 11V7a5 5 0 0 1 10 0v4'/>",
	unlink:
		"<path d='m18.84 12.25 1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71'/><path d='m5.17 11.75-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71'/><path d='M8 2v3'/><path d='M2 8h3'/><path d='M16 19v3'/><path d='M19 16h3'/>",
	clock: "<circle cx='12' cy='12' r='10'/><path d='M12 6v6l4 2'/>",
	check: "<path d='M20 6 9 17l-5-5'/>",
	done: "<circle cx='12' cy='12' r='10'/><path d='m16 9-5.5 5.5L8 12'/>",
	clipboard:
		"<rect x='8' y='2' width='8' height='4' rx='1'/><path d='M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'/>",
	folder:
		"<path d='M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z'/>",
	file: "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/>",
	text: "<path d='M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z'/><path d='M14 2v4a2 2 0 0 0 2 2h4'/><path d='M10 9H8'/><path d='M16 13H8'/><path d='M16 17H8'/>",
	archive:
		"<rect width='20' height='5' x='2' y='3' rx='1'/><path d='M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8'/><path d='M10 12h4'/>",
	image:
		"<rect width='18' height='18' x='3' y='3' rx='2'/><circle cx='9' cy='9' r='2'/><path d='m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21'/>",
	video:
		"<path d='m22 8-6 4 6 4V8Z'/><rect width='14' height='12' x='2' y='6' rx='2'/>",
	audio:
		"<path d='M9 18V5l12-2v13'/><circle cx='6' cy='18' r='3'/><circle cx='18' cy='16' r='3'/>",
};

export type IconName = keyof typeof PATHS;

/** The markup of an icon; the class names it in the style sheet. It says nothing to a screen reader. */
export const icon = (name: IconName): string =>
	`<span class="i i-${name}" aria-hidden="true"></span>`;

function rule(name: string, shapes: string): string {
	const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='#000' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${shapes}</svg>`;
	const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
	return `.i-${name} { -webkit-mask-image: ${url}; mask-image: ${url}; }`;
}

export const ICON_STYLE = `.i { display: inline-block; flex: none; width: 20px; height: 20px; background: currentColor; -webkit-mask: center / contain no-repeat; mask: center / contain no-repeat; }
${Object.entries(PATHS)
	.map(([name, shapes]) => rule(name, shapes))
	.join("\n")}
`;

// ANSI colors for terminal output. Respects NO_COLOR / FORCE_COLOR and non-TTY stdout.

const enabled = process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== "0" : !process.env.NO_COLOR && !!process.stdout.isTTY;

const wrap = (open: number, close: number) => (s: string | number) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : String(s));

export const c = {
	bold: wrap(1, 22),
	dim: wrap(2, 22),
	red: wrap(31, 39),
	green: wrap(32, 39),
	yellow: wrap(33, 39),
	blue: wrap(34, 39),
	magenta: wrap(35, 39),
	cyan: wrap(36, 39),
	gray: wrap(90, 39),
	underline: wrap(4, 24),
};

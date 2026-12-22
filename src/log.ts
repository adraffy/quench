// What quench prints after its banner, while it runs: these lines can come hours apart, so each
// starts with the local time.

import { c } from "./color.ts";

/** Local time as HH:MM:SS. */
export const clock = (d = new Date()) => [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");

export const logWarn = (...args: unknown[]) => console.warn(c.gray(clock()), ...args);
export const logError = (...args: unknown[]) => console.error(c.gray(clock()), ...args);

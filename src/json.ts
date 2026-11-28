/** JSON.stringify with bigints as decimal strings. */
export function toJSON(value: unknown, space?: number) {
	return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), space);
}

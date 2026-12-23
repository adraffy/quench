// Parsing and validation of user-entered ABI values.
// No Node/Bun imports: shared with the browser UI.

import type { AbiParameter } from "viem";
import { getAddress, isAddress, isHex } from "viem";

export class ValueError extends Error {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(path ? `${path}: ${message}` : message);
		this.name = "ValueError";
	}
}

/** An ENS name where an address goes ("vitalik.eth", "0xabc.eth"): has a dot and isn't hex. Resolved by the server (src/ens.ts). */
export function looksLikeName(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const s = value.trim();
	return s.includes(".") && !/^0x[0-9a-f]*$/i.test(s);
}

const UNITS: Record<string, number> = { wei: 0, gwei: 9, ether: 18, eth: 18 };

/**
 * Parse an integer: `123`, `-5`, `0x1f`, `1_000`, `1e18`, `1.5e3`, `1.5 ether`, `2 gwei`.
 */
export function parseInteger(input: string | number | bigint): bigint {
	if (typeof input === "bigint") return input;
	if (typeof input === "number") {
		if (!Number.isSafeInteger(input)) throw new Error(`${input} is not a safe integer; pass it as a string`);
		return BigInt(input);
	}
	let s = input.trim().replace(/_/g, "").toLowerCase();
	if (!s) throw new Error("empty");
	let neg = false;
	if (s.startsWith("-")) {
		neg = true;
		s = s.slice(1).trim();
	}
	if (/^0x[0-9a-f]+$/.test(s)) return (neg ? -1n : 1n) * BigInt(s);
	let decimals = 0;
	const unit = s.match(/^(.*?)\s*([a-z]+)$/);
	if (unit) {
		const d = UNITS[unit[2]!];
		if (d === undefined) throw new Error(`unknown unit "${unit[2]}" (use wei, gwei or ether)`);
		decimals = d;
		s = unit[1]!;
	}
	const m = s.match(/^(\d*)(?:\.(\d*))?(?:e(\d+))?$/);
	if (!m || (!m[1] && !m[2])) throw new Error(`not a number: "${input}"`);
	const whole = m[1] || "0";
	const frac = (m[2] ?? "").replace(/0+$/, "");
	const exp = decimals + Number(m[3] ?? 0);
	if (exp > 100) throw new Error(`exponent too large`);
	if (frac.length > exp) throw new Error(`"${input}" is not a whole number`);
	const v = BigInt(whole + frac.padEnd(exp, "0"));
	return neg ? -v : v;
}

export function intRange(type: string): [bigint, bigint] | undefined {
	const m = type.match(/^(u?)int(\d*)$/);
	if (!m) return;
	const bits = BigInt(m[2] || 256);
	return m[1] ? [0n, 2n ** bits - 1n] : [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n];
}

function arraySuffix(type: string): { inner: string; length?: number } | undefined {
	const m = type.match(/^(.*)\[(\d*)\]$/);
	if (!m) return;
	return { inner: m[1]!, length: m[2] ? Number(m[2]) : undefined };
}

/** An enum's member names, by the type's name in the ABI ("Registry.Mode"). Read from the source (src/enums.ts). */
export type Enums = Record<string, string[]>;

/** An ABI parameter that may know its enum's member names (see withEnums). */
export type EnumParam = AbiParameter & { members?: readonly string[] };

const enumName = (p: AbiParameter) => p.internalType?.match(/^enum ([^[]+)/)?.[1];

/** `params` with each enum's member names on it (`members`), in tuples too: a value can then be given by name. */
export function withEnums(params: readonly AbiParameter[], enums: Enums | undefined): readonly EnumParam[] {
	if (!enums) return params;
	return params.map((p) => {
		const name = enumName(p);
		const members = name !== undefined && Object.hasOwn(enums, name) ? enums[name] : undefined;
		const { components } = p as { components?: readonly AbiParameter[] };
		return { ...p, ...(members ? { members } : {}), ...(components ? { components: withEnums(components, enums) } : {}) } as EnumParam;
	});
}

/** An enum value's member name, when it's known: 1 → "Allowlist". */
export function memberOf(value: unknown, members: readonly string[] | undefined): string | undefined {
	return members && /^\d+$/.test(String(value)) ? members[Number(value)] : undefined;
}

/** An enum's value from a member's name; undefined when it isn't a name (a number, say). */
function parseMember(param: EnumParam, value: unknown): bigint | undefined {
	const name = enumName(param);
	if (name === undefined || typeof value !== "string" || !/^[A-Za-z_$][\w$]*$/.test(value.trim())) return undefined;
	const { members } = param;
	if (!members) throw new Error(`the names in ${name} aren't known here (its source isn't the deployed code's, or changed since the build): give the member's number`);
	const i = members.indexOf(value.trim());
	if (i < 0) throw new Error(`"${value.trim()}" isn't in ${name}: ${members.join(", ")}`);
	return BigInt(i);
}

/** Convert a JSON-ish value into what viem expects for `param`, validating along the way. */
export function coerceValue(param: AbiParameter, value: unknown, path = param.name ?? ""): unknown {
	const { type } = param;
	const fail = (msg: string): never => {
		throw new ValueError(path, msg);
	};

	const arr = arraySuffix(type);
	if (arr) {
		if (!Array.isArray(value)) fail(`expected an array`);
		const list = value as unknown[];
		if (arr.length !== undefined && list.length !== arr.length) fail(`expected ${arr.length} items, got ${list.length}`);
		const inner = { ...param, type: arr.inner } as AbiParameter;
		return list.map((v, i) => coerceValue(inner, v, `${path}[${i}]`));
	}

	if (type === "tuple") {
		const components = (param as { components?: readonly AbiParameter[] }).components ?? [];
		if (Array.isArray(value)) {
			if (value.length !== components.length) fail(`expected ${components.length} fields, got ${value.length}`);
			return components.map((c, i) => coerceValue(c, value[i], `${path}.${c.name || i}`));
		}
		if (value && typeof value === "object") {
			return components.map((c, i) => {
				const key = c.name || String(i);
				if (!(key in value)) fail(`missing field "${key}"`);
				return coerceValue(c, (value as Record<string, unknown>)[key], `${path}.${key}`);
			});
		}
		return fail(`expected a tuple (array or object)`);
	}

	if (type === "address") {
		if (typeof value !== "string") return fail(`expected an address`);
		const s = value.trim();
		if (looksLikeName(s)) return fail(`"${s}" is an ENS name, which needs resolving first`);
		if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return fail(`not an address: "${s}"`);
		if (!isAddress(s, { strict: true }) && s !== `0x${s.slice(2).toUpperCase()}`) {
			return fail(`bad checksum: "${s}"`);
		}
		return getAddress(s);
	}

	if (type === "bool") {
		if (typeof value === "boolean") return value;
		if (value === "true") return true;
		if (value === "false") return false;
		return fail(`expected true or false`);
	}

	if (type === "string") {
		if (typeof value !== "string") return fail(`expected a string`);
		return value;
	}

	const bytes = type.match(/^bytes(\d*)$/);
	if (bytes) {
		if (typeof value !== "string" || !isHex(value, { strict: true })) return fail(`expected hex`);
		const hex = value.toLowerCase();
		if (hex.length % 2) return fail(`hex must have an even number of digits`);
		if (bytes[1]) {
			const n = Number(bytes[1]);
			if (hex.length !== 2 + n * 2) return fail(`expected ${n} bytes, got ${(hex.length - 2) / 2}`);
		}
		return hex;
	}

	const range = intRange(type);
	if (range) {
		let v: bigint;
		try {
			v = parseMember(param, value) ?? parseInteger(value as string);
		} catch (err) {
			return fail((err as Error).message);
		}
		if (v < range[0] || v > range[1]) return fail(`out of range for ${type}`);
		const { members } = param as EnumParam;
		if (members && v >= BigInt(members.length)) return fail(`${enumName(param)} has no member ${v}: ${members.map((m, i) => `${i} ${m}`).join(", ")}`);
		return v;
	}

	return fail(`unsupported type ${type}`);
}

export function coerceArgs(params: readonly AbiParameter[], values: unknown): unknown[] {
	if (!Array.isArray(values)) throw new ValueError("", "args must be an array");
	if (values.length !== params.length) {
		throw new ValueError("", `expected ${params.length} argument${params.length === 1 ? "" : "s"}, got ${values.length}`);
	}
	return params.map((p, i) => coerceValue(p, values[i], p.name || `arg${i}`));
}

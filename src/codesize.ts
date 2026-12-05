// How big a contract's code is, against the limits Ethereum (and most EVM chains) enforce.
// Shared with the page, so it imports nothing.

/** EIP-170: the most code a contract can have on chain. */
export const CODE_LIMIT = 24_576;
/** EIP-3860: the most init code (creation code + constructor args) a deployment can run. */
export const INITCODE_LIMIT = 49_152;
/** From this share of a limit, the size is worth a look. */
export const NEAR_LIMIT = 0.9;

/** Bytes in a 0x-prefixed hex string. */
export const byteLength = (hex: string) => Math.max(0, (hex.length - 2) / 2);

export type CodeSize = { code: number; initcode: number };

/** Why `size` can't be deployed where these limits apply (empty when it can). */
export function sizeProblems(size: CodeSize): string[] {
	const out: string[] = [];
	if (size.code > CODE_LIMIT) out.push(`the code is ${size.code.toLocaleString("en-US")} bytes, over the ${CODE_LIMIT.toLocaleString("en-US")}-byte limit (EIP-170)`);
	if (size.initcode > INITCODE_LIMIT) out.push(`the init code is ${size.initcode.toLocaleString("en-US")} bytes, over the ${INITCODE_LIMIT.toLocaleString("en-US")}-byte limit (EIP-3860)`);
	return out;
}

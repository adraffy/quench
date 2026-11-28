import type { Hex } from "viem";
import { keccak256 } from "viem";

/**
 * The CBOR metadata solc appends to runtime code: `<cbor map> <uint16 length>`.
 * Returns it as hex (without 0x), or undefined if the code doesn't end with one.
 */
export function metadataTrailer(runtime: Hex): string | undefined {
	const hex = runtime.slice(2);
	if (hex.length < 4) return;
	const len = parseInt(hex.slice(-4), 16);
	const total = (len + 2) * 2;
	if (len === 0 || total > hex.length) return;
	const trailer = hex.slice(-total);
	const head = parseInt(trailer.slice(0, 2), 16);
	if (head < 0xa1 || head > 0xa5) return; // CBOR map with 1–5 entries
	return trailer;
}

/** Creation bytecode with the contract's own metadata trailer removed. */
export function stripMetadata(creation: Hex, runtime: Hex): Hex {
	const trailer = metadataTrailer(runtime);
	if (!trailer) return creation;
	const hex = creation.slice(2);
	const i = hex.lastIndexOf(trailer);
	if (i < 0 || i % 2) return creation;
	return `0x${hex.slice(0, i)}${hex.slice(i + trailer.length)}`;
}

/** keccak256 of the creation bytecode, ignoring the metadata hash (comments, paths, file moves). */
export function codeHash(creation: Hex, runtime: Hex): Hex {
	return keccak256(stripMetadata(creation, runtime));
}

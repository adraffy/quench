// Which contracts ENSv2's reverse registrars would let someone name, from the ABI.

import { describe, expect, test } from "bun:test";
import { parseAbi } from "viem";
import { nameableVia } from "../src/nameable.ts";
import { orList } from "../ui/lib/format.ts";

describe("nameableVia", () => {
	test("each way, and all of them in the registrars' order", () => {
		const owner = "function owner() view returns (address)";
		const namer = "function isContractNamer(address namer) view returns (bool)";
		const role = "function hasRole(bytes32 role, address account) view returns (bool)";
		expect(nameableVia(parseAbi([owner]))).toEqual(["Ownable"]);
		expect(nameableVia(parseAbi([namer]))).toEqual(["IContractNamer"]);
		expect(nameableVia(parseAbi([role]))).toEqual(["AccessControl"]);
		expect(nameableVia(parseAbi([role, namer, owner]))).toEqual(["Ownable", "IContractNamer", "AccessControl"]);
	});

	test("the same name with another signature doesn't count", () => {
		expect(nameableVia(parseAbi(["function owner(uint256 id) view returns (address)"]))).toEqual([]);
		expect(nameableVia(parseAbi(["function owner() view returns (bytes32)"]))).toEqual([]);
		// OpenZeppelin's AccessManager
		expect(nameableVia(parseAbi(["function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)"]))).toEqual([]);
	});

	test("listed as in a sentence", () => {
		expect(orList(["Ownable"])).toBe("Ownable");
		expect(orList(["Ownable", "IContractNamer"])).toBe("Ownable or IContractNamer");
		expect(orList(["Ownable", "IContractNamer", "AccessControl"])).toBe("Ownable, IContractNamer, or AccessControl");
	});

	test("nothing: not nameable, unless a fallback may answer", () => {
		expect(nameableVia([])).toEqual([]);
		expect(nameableVia(parseAbi(["receive() external payable"]))).toEqual([]);
		expect(nameableVia(parseAbi(["fallback() external payable"]))).toBeUndefined();
		expect(nameableVia(parseAbi(["fallback() external payable", "function owner() view returns (address)"]))).toEqual(["Ownable"]);
	});
});

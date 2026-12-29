// Warn when a CREATE2 or CREATE3 deploy would leave the factory in charge. Through the deterministic deployer,
// msg.sender in the constructor is the factory (with CREATE3, a proxy made for this one deployment), so `owner = msg.sender` (Ownable) or granting
// DEFAULT_ADMIN_ROLE to msg.sender (AccessControl) hands the contract to a factory nobody controls.
//
// To see what the constructor would set without deploying, an eth_call runs a small probe contract,
// placed with a state override (works on any RPC that supports eth_call overrides): it deploys
// through the factory, then reads the new contract in the same call. Its source:
//
//   contract OwnerProbe {
//       function run(address factory, bytes calldata data, bytes[] calldata queries) external payable
//           returns (address deployed, bytes[] memory results)
//       {
//           (bool ok, bytes memory ret) = factory.call{value: msg.value}(data);
//           require(ok && ret.length == 20, "deploy failed");
//           deployed = address(bytes20(ret));
//           results = new bytes[](queries.length);
//           for (uint256 i; i < queries.length; i++) {
//               (bool s, bytes memory r) = deployed.staticcall(queries[i]);
//               if (s) results[i] = r;
//           }
//       }
//   }
//
// (solc 0.8.30, optimizer 200 runs, no metadata; runtime code below)

import type { Abi, Address, Hex, PublicClient, StateOverride } from "viem";
import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, zeroHash } from "viem";

const PROBE: Address = "0x00000000000000000000000000000071756e6368"; // "quench"
const PROBE_CODE: Hex = "0x60806040526004361061001d575f3560e01c806395ad0b4614610021575b5f5ffd5b61003461002f366004610268565b61004b565b604051610042929190610324565b60405180910390f35b5f60605f5f886001600160a01b031634898960405161006b9291906103b7565b5f6040518083038185875af1925050503d805f81146100a5576040519150601f19603f3d011682016040523d82523d5f602084013e6100aa565b606091505b50915091508180156100bd575080516014145b6100fd5760405162461bcd60e51b815260206004820152600d60248201526c19195c1b1bde4819985a5b1959609a1b604482015260640160405180910390fd5b610106816103c6565b60601c93508467ffffffffffffffff81111561012457610124610419565b60405190808252806020026020018201604052801561015757816020015b60608152602001906001900390816101425790505b5092505f5b85811015610213575f5f866001600160a01b03168989858181106101825761018261042d565b90506020028101906101949190610441565b6040516101a29291906103b7565b5f60405180830381855afa9150503d805f81146101da576040519150601f19603f3d011682016040523d82523d5f602084013e6101df565b606091505b5091509150811561020957808684815181106101fd576101fd61042d565b60200260200101819052505b505060010161015c565b5050509550959350505050565b5f5f83601f840112610230575f5ffd5b50813567ffffffffffffffff811115610247575f5ffd5b6020830191508360208260051b8501011115610261575f5ffd5b9250929050565b5f5f5f5f5f6060868803121561027c575f5ffd5b85356001600160a01b0381168114610292575f5ffd5b9450602086013567ffffffffffffffff8111156102ad575f5ffd5b8601601f810188136102bd575f5ffd5b803567ffffffffffffffff8111156102d3575f5ffd5b8860208284010111156102e4575f5ffd5b60209190910194509250604086013567ffffffffffffffff811115610307575f5ffd5b61031388828901610220565b969995985093965092949392505050565b5f6040820160018060a01b03851683526040602084015280845180835260608501915060608160051b8601019250602086015f5b828110156103aa57605f19878603018452815180518087528060208301602089015e5f602082890101526020601f19601f83011688010196505050602082019150602084019350600181019050610358565b5092979650505050505050565b818382375f9101908152919050565b805160208201516bffffffffffffffffffffffff19811691906014821015610412576bffffffffffffffffffffffff196bffffffffffffffffffffffff198360140360031b1b82161692505b5050919050565b634e487b7160e01b5f52604160045260245ffd5b634e487b7160e01b5f52603260045260245ffd5b5f5f8335601e19843603018112610456575f5ffd5b83018035915067ffffffffffffffff821115610470575f5ffd5b602001915036819003821315610261575f5ffd";
const probeAbi = parseAbi(["function run(address factory, bytes data, bytes[] queries) payable returns (address deployed, bytes[] results)"]);
const queryAbi = parseAbi(["function owner() view returns (address)", "function hasRole(bytes32 role, address account) view returns (bool)"]);

const has = (abi: Abi, sig: "owner" | "hasRole") =>
	abi.some((x) => x.type === "function" && x.name === sig && (sig === "owner" ? x.inputs.length === 0 : x.inputs.length === 2));

/** Who creates the contract, so `msg.sender` in its constructor: called with `data`, it returns the 20-byte address. */
export type Creator = { address: Address; name: string; data: Hex; override?: StateOverride };

/**
 * What a CREATE2 or CREATE3 deploy would hand to its creator, as warnings for the preview and the plan.
 * Empty when the contract has neither `owner()` nor `hasRole`, or the RPC can't run the probe.
 */
export async function factoryOwnership(client: PublicClient, abi: Abi, by: Creator, value: bigint, from: Address): Promise<string[]> {
	const queries: { kind: "owner" | "admin"; data: Hex }[] = [];
	if (has(abi, "owner")) queries.push({ kind: "owner", data: encodeFunctionData({ abi: queryAbi, functionName: "owner" }) });
	if (has(abi, "hasRole")) queries.push({ kind: "admin", data: encodeFunctionData({ abi: queryAbi, functionName: "hasRole", args: [zeroHash, by.address] }) });
	if (!queries.length) return [];
	let results: readonly Hex[];
	try {
		const res = await client.call({
			account: from,
			to: PROBE,
			value,
			data: encodeFunctionData({ abi: probeAbi, functionName: "run", args: [by.address, by.data, queries.map((q) => q.data)] }),
			stateOverride: [{ address: PROBE, code: PROBE_CODE }, ...(by.override ?? [])],
		});
		[, results] = decodeFunctionResult({ abi: probeAbi, functionName: "run", data: res.data ?? "0x" });
	} catch {
		return []; // no state overrides, or the deploy itself fails (reported elsewhere)
	}
	const warnings: string[] = [];
	queries.forEach((q, i) => {
		const r = results[i];
		if (!r || r === "0x") return;
		try {
			if (q.kind === "owner" && getAddress(decodeFunctionResult({ abi: queryAbi, functionName: "owner", data: r })) === getAddress(by.address)) {
				warnings.push(`owner() would be the ${by.name}, not you: the constructor sees it as msg.sender, so no one could call its owner-only functions, or give it an ENS name as its owner. Pass the owner as a constructor argument, or deploy with CREATE.`);
			}
			if (q.kind === "admin" && decodeFunctionResult({ abi: queryAbi, functionName: "hasRole", data: r })) {
				warnings.push(`The ${by.name} would hold DEFAULT_ADMIN_ROLE, not you: the constructor sees it as msg.sender, so no one could grant or revoke roles, or give it an ENS name as its admin. Pass the admin as a constructor argument, or deploy with CREATE.`);
			}
		} catch {}
	});
	return warnings;
}

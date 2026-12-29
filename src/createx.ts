// CREATE3 through CreateX (github.com/pcaversaccio/createx, the same address on most chains): CREATE2
// puts a tiny proxy at an address that depends only on the salt, and the proxy creates the contract.
// So the address doesn't depend on the code or its arguments, and code there doesn't prove what was
// deployed, as it does with CREATE2.
//
// CreateX hashes the salt first ("guards" it). A salt that starts with the sender's address can only
// be used by that sender; its 21st byte is 0 for the same address on every chain, 1 for this chain only.
//
// A throwaway anvil has no CreateX, so quench puts this there: only deployCreate3, with CreateX's
// addresses, salt rules and errors (test/create3.test.ts can compare it with the real one).
//
//   contract LocalCreateX {
//       error FailedContractCreation(address emitter);
//       error InvalidSalt(address emitter);
//
//       function deployCreate3(bytes32 salt, bytes calldata initCode) external payable returns (address deployed) {
//           address locked = address(bytes20(salt));
//           bytes1 flag = salt[20];
//           bytes32 guarded = keccak256(abi.encode(salt));
//           if (locked == msg.sender || locked == address(0)) {
//               if (flag > 0x01) revert InvalidSalt(address(this));
//               if (locked == msg.sender) guarded = flag == 0x01 ? keccak256(abi.encode(msg.sender, block.chainid, salt)) : keccak256(abi.encode(msg.sender, salt));
//               else if (flag == 0x01) guarded = keccak256(abi.encode(block.chainid, salt));
//           }
//           bytes memory code = hex"67363d3d37363d34f03d5260086018f3";
//           address proxy;
//           assembly { proxy := create2(0, add(code, 32), mload(code), guarded) }
//           if (proxy == address(0)) revert FailedContractCreation(address(this));
//           deployed = address(uint160(uint256(keccak256(abi.encodePacked(hex"d694", proxy, hex"01")))));
//           (bool ok,) = proxy.call{value: msg.value}(initCode);
//           if (!ok || deployed.code.length == 0) revert FailedContractCreation(address(this));
//       }
//   }
//
// (solc 0.8.30, optimizer 200 runs, no metadata; runtime code below)

import type { Address, Hex, StateOverride } from "viem";
import { concat, decodeFunctionData, encodeFunctionData, getContractAddress, isHex, keccak256, pad, parseAbi, size, slice, toHex, zeroAddress } from "viem";

export const CREATEX: Address = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed";

export const LOCAL_CREATEX_CODE: Hex = "0x60806040526004361061001d575f3560e01c80639c36a28614610021575b5f5ffd5b61003461002f366004610306565b610050565b6040516001600160a01b03909116815260200160405180910390f35b5f606084901c818560141a60f81b90505f8660405160200161007491815260200190565b604051602081830303815290604052805190602001209050336001600160a01b0316836001600160a01b031614806100b357506001600160a01b038316155b156101bc57600160f81b6001600160f81b0319831611156100ee576040516313b3a2a160e01b81523060048201526024015b60405180910390fd5b336001600160a01b0384160361017b57600160f81b6001600160f81b0319831614610141576040805133602082015290810188905260600160405160208183030381529060405280519060200120610174565b60408051336020820152469181019190915260608101889052608001604051602081830303815290604052805190602001205b90506101bc565b6001600160f81b03198216600160f81b036101bc57604080514660208201529081018890526060016040516020818303038152906040528051906020012090505b6040805180820190915260108082526f67363d3d37363d34f03d5260086018f360801b602083019081525f91849183f590506001600160a01b0381166102175760405163602e773d60e11b81523060048201526024016100e5565b6040516135a560f21b60208201526bffffffffffffffffffffffff19606083901b166022820152600160f81b6036820152603701604051602081830303815290604052805190602001205f1c95505f816001600160a01b0316348a8a60405161028192919061037d565b5f6040518083038185875af1925050503d805f81146102bb576040519150601f19603f3d011682016040523d82523d5f602084013e6102c0565b606091505b505090508015806102d957506001600160a01b0387163b155b156102f95760405163602e773d60e11b81523060048201526024016100e5565b5050505050509392505050565b5f5f5f60408486031215610318575f5ffd5b83359250602084013567ffffffffffffffff811115610335575f5ffd5b8401601f81018613610345575f5ffd5b803567ffffffffffffffff81111561035b575f5ffd5b86602082840101111561036c575f5ffd5b939660209190910195509293505050565b818382375f910190815291905056";

const abi = parseAbi(["function deployCreate3(bytes32 salt, bytes initCode) payable returns (address)"]);

const PROXY_INITCODE: Hex = "0x67363d3d37363d34f03d5260086018f3";
/** runs its calldata with CREATE, like CreateX's proxy, and returns the 20-byte address (for the ownership probe) */
const RETURNING_PROXY: Hex = "0x363d3d37363d34f03d526014600cf3";

/** The salt CREATE3 gets by default: only `from` can use it (its address, a zero byte), then 11 bytes that tell deployments apart. */
export const lockedSalt = (from: Address, id: Hex): Hex => concat([from, "0x00", slice(id, 0, 11)]).toLowerCase() as Hex;

/** What CreateX makes of a salt from `from`; `open`: anyone else gets the same. An error when CreateX would refuse it. */
export function guardSalt(salt: Hex, from: Address, chainId: number): { guarded: Hex; open: boolean } | { error: string } {
	if (!isHex(salt) || size(salt) !== 32) return { error: "salt must be 32 bytes of hex" };
	const owner = slice(salt, 0, 20).toLowerCase();
	const flag = Number(slice(salt, 20, 21));
	const mine = owner === from.toLowerCase();
	if (!mine && owner !== zeroAddress) return { guarded: keccak256(salt), open: true };
	if (flag > 1) return { error: `CreateX refuses this salt: after ${mine ? "your address" : "20 zero bytes"}, the next byte must be 00 (the same address on every chain) or 01 (this chain only)` };
	const chain = flag ? [pad(toHex(chainId))] : [];
	return { guarded: keccak256(concat([...(mine ? [pad(from)] : []), ...chain, salt])), open: !mine };
}

/** The warning for an `open` salt. */
export const OPEN_SALT =
	"this salt isn't locked to your account (it doesn't start with your address), so anyone can use it: they could deploy something else at this address, on any chain where you haven't yet";

/** The proxy a guarded salt gives, and the contract it creates (its first, so nonce 1). */
export function create3Addresses(guarded: Hex): { proxy: Address; address: Address } {
	const proxy = getContractAddress({ opcode: "CREATE2", from: CREATEX, salt: guarded, bytecode: PROXY_INITCODE });
	return { proxy, address: getContractAddress({ from: proxy, nonce: 1n }) };
}

export const create3Data = (salt: Hex, initcode: Hex): Hex => encodeFunctionData({ abi, functionName: "deployCreate3", args: [salt, initcode] });

/** The salt and init code of a call to CreateX's deployCreate3, or undefined for another call. */
export function readCreate3(data: Hex): { salt: Hex; initcode: Hex } | undefined {
	try {
		const [salt, initcode] = decodeFunctionData({ abi, data }).args;
		return { salt, initcode };
	} catch {
		return undefined;
	}
}

/** For an eth_call: a `proxy` that runs what it's called with as init code and returns the address, which is the one it will have. */
export const returningProxy = (proxy: Address): StateOverride => [{ address: proxy, code: RETURNING_PROXY, nonce: 1 }];

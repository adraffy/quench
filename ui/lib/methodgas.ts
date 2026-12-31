/**
 * Gas a deployment uses beyond what plain CREATE would, by the size of its init code: a base cost, copying
 * and hashing by the 32-byte word, and the EVM's memory cost (words² / 512, for each copy it holds).
 * Fitted to deployments on a mainnet fork, through the deterministic deployer and the real CreateX; within
 * about 100 gas (test/methodgas.test.ts). `stateGas`: the chain charges for new state (EIP-8037), so the
 * proxy that CreateX creates costs more, and so does calling another contract.
 */
export function extraGas(method: "create2" | "create3", initcodeBytes: number, stateGas = false): number {
	const words = Math.ceil(initcodeBytes / 32);
	const [base, perWord, copies, repriced] = method === "create2" ? [593, 12, 1, 3000] : [39_540, 82, 5, 177_330];
	return Math.round(base + (stateGas ? repriced : 0) + perWord * words + (copies * words ** 2) / 512);
}

/** "+900 gas", to the nearest hundred. */
export const fmtExtraGas = (gas: number) => `+${(Math.round(gas / 100) * 100).toLocaleString("en-US")} gas`;

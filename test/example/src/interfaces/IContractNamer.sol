// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev From ENSv2 (ensdomains/contracts-v2): the reverse registrars ask it who may name a contract.
interface IContractNamer {
    /// @notice Whether `namer` may set this contract's ENS primary name.
    function isContractNamer(address namer) external view returns (bool);
}

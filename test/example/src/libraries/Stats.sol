// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice An external library: deployed once, and contracts that use it are linked to its address
/// (they call it with DELEGATECALL).
library Stats {
    function sum(uint256[] memory xs) public pure returns (uint256 total) {
        for (uint256 i; i < xs.length; ++i) total += xs[i];
    }

    function mean(uint256[] memory xs) external pure returns (uint256) {
        return xs.length == 0 ? 0 : sum(xs) / xs.length;
    }
}

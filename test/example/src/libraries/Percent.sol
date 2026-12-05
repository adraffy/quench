// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice An internal library: its functions are copied into each contract that uses them,
/// so it is never deployed on its own.
library Percent {
    /// @return `points` basis points of `amount`
    function bps(uint256 amount, uint256 points) internal pure returns (uint256) {
        return (amount * points) / 10_000;
    }
}

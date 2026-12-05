// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Percent} from "./libraries/Percent.sol";
import {Stats} from "./libraries/Stats.sol";

/// @notice Records amounts less a fee. Uses an internal library (Percent, inlined) and an
/// external one (Stats, linked: deploy Stats first).
/// @dev The fee is kept by no one: it's simply not recorded.
contract Ledger {
    using Percent for uint256;

    uint256 public immutable feeBps;
    uint256[] public entries;

    event Added(uint256 amount, uint256 fee);

    /// @param feeBps_ The fee, in basis points (250 = 2.5%).
    constructor(uint256 feeBps_) {
        feeBps = feeBps_;
    }

    function add(uint256 amount) external {
        uint256 fee = amount.bps(feeBps);
        entries.push(amount - fee);
        emit Added(amount, fee);
    }

    function total() external view returns (uint256) {
        return Stats.sum(entries);
    }

    function average() external view returns (uint256) {
        return Stats.mean(entries);
    }
}

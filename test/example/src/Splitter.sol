// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Splits ETH between payees by shares. Shows a payable constructor
/// and an array of structs in quench's constructor form.
contract Splitter {
    struct Payee {
        address account;
        uint96 shares;
    }

    Payee[] public payees;
    uint256 public totalShares;

    error NoPayees();
    error ZeroShares(uint256 index);
    error PaymentFailed(address account);

    /// @param payees_ Who gets a share, and how many shares each.
    constructor(Payee[] memory payees_) payable {
        if (payees_.length == 0) revert NoPayees();
        for (uint256 i; i < payees_.length; i++) {
            if (payees_[i].shares == 0) revert ZeroShares(i);
            payees.push(payees_[i]);
            totalShares += payees_[i].shares;
        }
    }

    function release() external {
        uint256 balance = address(this).balance;
        for (uint256 i; i < payees.length; i++) {
            address account = payees[i].account;
            (bool ok,) = payable(account).call{value: (balance * payees[i].shares) / totalShares}("");
            if (!ok) revert PaymentFailed(account);
        }
    }

    receive() external payable {}
}

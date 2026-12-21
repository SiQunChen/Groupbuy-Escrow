// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title NaivePushRefundBaseline
 * @notice Anti-pattern baseline contract using an O(N) for-loop push refund.
 *         Exists strictly for empirical scalability comparison against GroupBuyEscrow's
 *         O(1) pull-based claimRefund() design.
 */
contract NaivePushRefundBaseline {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    address[] public buyers;
    mapping(address => uint256) public deposits;
    bool public refunded;

    constructor(address tokenAddress) {
        token = IERC20(tokenAddress);
    }

    function join(uint256 amount) external {
        if (deposits[msg.sender] == 0) {
            buyers.push(msg.sender);
        }
        deposits[msg.sender] += amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function refundAllPush() external {
        require(!refunded, "Already refunded");
        refunded = true;
        uint256 len = buyers.length;
        for (uint256 i = 0; i < len; i++) {
            address buyer = buyers[i];
            uint256 amt = deposits[buyer];
            if (amt > 0) {
                deposits[buyer] = 0;
                token.safeTransfer(buyer, amt);
            }
        }
    }

    function buyerCount() external view returns (uint256) {
        return buyers.length;
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {GroupBuyEscrow} from "../GroupBuyEscrow.sol";

/**
 * @title RevertingReceiver
 * @notice Security test harness that always reverts on incoming native ETH transfers,
 *         proving pull-based settlements cannot be griefed/DoS-ed by reverting counterparties.
 */
contract RevertingReceiver {
    GroupBuyEscrow public immutable escrow;
    bool public rejectETH = true;

    error AlwaysReverts();

    constructor(address escrowAddress) {
        escrow = GroupBuyEscrow(escrowAddress);
    }

    function createCampaign(GroupBuyEscrow.CampaignParams calldata p) external returns (uint256) {
        return escrow.createCampaign(p);
    }

    function confirmCampaign(uint256 campaignId) external {
        escrow.confirmCampaign(campaignId);
    }

    function joinETH(uint256 campaignId, uint64 quantity) external payable {
        escrow.joinCampaign{value: msg.value}(campaignId, quantity);
    }

    function openDispute(uint256 campaignId, bytes32 evidenceHash) external {
        escrow.openDispute(campaignId, evidenceHash);
    }

    function confirmReceipt(uint256 campaignId) external {
        escrow.confirmReceipt(campaignId);
    }

    function withdrawETH() external {
        escrow.withdraw(address(0));
    }

    receive() external payable {
        if (rejectETH) revert AlwaysReverts();
    }
}

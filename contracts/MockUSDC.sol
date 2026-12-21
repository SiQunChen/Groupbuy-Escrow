// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/**
 * @title MockUSDC
 * @notice 6-decimal test stablecoin supporting both standard ERC-20 approve/transferFrom
 *         and EIP-2612 permit for gas benchmarking and L2 testnet demos.
 */
contract MockUSDC is ERC20, ERC20Permit {
    uint256 public constant MAX_FAUCET_AMOUNT = 100_000 * 1e6;

    error FaucetAmountExceeded();

    event FaucetMinted(address indexed to, uint256 amount);

    constructor() ERC20("Mock USD Coin", "mUSDC") ERC20Permit("Mock USD Coin") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /**
     * @notice Public testnet faucet capped at 100,000 mUSDC per call.
     */
    function faucet(address to, uint256 amount) external {
        if (amount > MAX_FAUCET_AMOUNT) revert FaucetAmountExceeded();
        _mint(to, amount);
        emit FaucetMinted(to, amount);
    }
}

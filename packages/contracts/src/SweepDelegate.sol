// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {SafeTransfer, Sig} from "./SafeTransfer.sol";

/// @title SweepDelegate
/// @notice EIP-7702 delegate for user deposit addresses. When installed, the
/// account can move one asset to a treasury, either by calling itself or with
/// its own EIP-712 signature (so a relayer can submit and pay).
///
/// THE HIGHEST-RISK CONTRACT IN THE SYSTEM: it stays installed on funded
/// accounts. No owner, no admin, no upgrade path, no storage, no external calls
/// except the single token transfer (or native send) to the signed treasury.
///
/// The domain's verifyingContract is the account itself (address(this) under
/// 7702) and chainId is block.chainid, so a signature is bound to one account on
/// one chain. Replays can only re-send funds to the same signed treasury, before
/// the deadline.
contract SweepDelegate {
    bytes32 public constant SWEEP_TYPEHASH =
        keccak256("Sweep(address token,address treasury,uint256 amount,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    event Swept(address indexed token, address indexed treasury, uint256 amount);

    error Expired();
    error NotAuthorizedByAccount();
    error NativeSendFailed();

    /// Without this, a delegated deposit address would reject plain ETH deposits.
    receive() external payable {}

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("DexWalletSweepDelegate"), keccak256("1"), block.chainid, address(this)));
    }

    function sweepDigest(address token, address treasury, uint256 amount, uint256 deadline) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(SWEEP_TYPEHASH, token, treasury, amount, deadline)))
        );
    }

    /// @param token     ERC-20 address, or address(0) for the native asset
    /// @param sig       r||s||v by this account; ignored when the account calls itself
    function sweep(address token, address treasury, uint256 amount, uint256 deadline, bytes calldata sig) external {
        if (block.timestamp > deadline) revert Expired();
        if (msg.sender != address(this)) {
            if (Sig.recover(sweepDigest(token, treasury, amount, deadline), sig) != address(this)) revert NotAuthorizedByAccount();
        }
        if (token == address(0)) {
            (bool ok,) = treasury.call{value: amount}("");
            if (!ok) revert NativeSendFailed();
        } else {
            SafeTransfer.safeTransfer(token, treasury, amount);
        }
        emit Swept(token, treasury, amount);
    }
}

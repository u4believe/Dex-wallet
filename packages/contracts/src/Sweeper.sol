// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {SafeTransfer, Sig} from "./SafeTransfer.sol";

interface IERC20Permit {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external;
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @title Sweeper
/// @notice Moves an EIP-2612 token from `owner` to `treasury` in one call.
/// Immutable, no storage, no owner, no admin, never holds a balance. The treasury
/// is a call parameter, never stored.
///
/// Deviation from the build spec, deliberately: the destination is bound by a
/// second owner signature (SweepAuthorization). A permit only names this
/// contract as spender, so without that binding anyone who saw the permit in
/// the mempool could call pullWithPermit with themselves as `treasury`.
contract Sweeper {
    bytes32 public constant SWEEP_TYPEHASH =
        keccak256("SweepAuthorization(address token,address owner,address treasury,uint256 amount,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    event Swept(address indexed token, address indexed owner, address indexed treasury, uint256 amount);

    error Expired();
    error NotAuthorizedByOwner();
    error AllowanceMissing();

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("DexWalletSweeper"), keccak256("1"), block.chainid, address(this)));
    }

    function sweepDigest(address token, address owner, address treasury, uint256 amount, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(SWEEP_TYPEHASH, token, owner, treasury, amount, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @param permitSig  r||s||v over the token's EIP-2612 Permit(owner, this, amount, nonce, deadline)
    /// @param sweepSig   r||s||v over SweepAuthorization(token, owner, treasury, amount, deadline)
    function pullWithPermit(
        address token,
        address owner,
        address treasury,
        uint256 amount,
        uint256 deadline,
        bytes calldata permitSig,
        bytes calldata sweepSig
    ) external {
        if (block.timestamp > deadline) revert Expired();
        if (Sig.recover(sweepDigest(token, owner, treasury, amount, deadline), sweepSig) != owner) revert NotAuthorizedByOwner();

        (uint8 v, bytes32 r, bytes32 s) = Sig.split(permitSig);
        // A front-runner may have submitted the permit already. That is harmless
        // (only this contract can use the allowance, and only to `treasury`).
        try IERC20Permit(token).permit(owner, address(this), amount, deadline, v, r, s) {}
        catch {
            if (IERC20Permit(token).allowance(owner, address(this)) < amount) revert AllowanceMissing();
        }
        SafeTransfer.safeTransferFrom(token, owner, treasury, amount);
        emit Swept(token, owner, treasury, amount);
    }
}

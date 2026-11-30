/// TEST ONLY: a 6-decimal coin standing in for USDC on a Sui localnet.
module test_coin::usdc;

use sui::coin::{Self, TreasuryCap};

public struct USDC has drop {}

#[allow(deprecated_usage)]
fun init(w: USDC, ctx: &mut TxContext) {
    let (cap, meta) = coin::create_currency(w, 6, b"USDC", b"Test USD Coin", b"", option::none(), ctx);
    transfer::public_freeze_object(meta);
    // Shared so anyone can mint on localnet. Never deploy this anywhere else.
    transfer::public_share_object(cap);
}

/// Mint a Coin<USDC> object to `to`.
public fun mint(cap: &mut TreasuryCap<USDC>, amount: u64, to: address, ctx: &mut TxContext) {
    transfer::public_transfer(coin::mint(cap, amount, ctx), to)
}

/// Mint straight into `to`'s ADDRESS BALANCE (no coin object), the way modern deposits can arrive.
public fun mint_to_address_balance(cap: &mut TreasuryCap<USDC>, amount: u64, to: address, ctx: &mut TxContext) {
    coin::send_funds(coin::mint(cap, amount, ctx), to)
}

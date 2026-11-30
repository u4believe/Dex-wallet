/// TEST ONLY: a 6-decimal fungible asset standing in for USDC on localnet.
module test_fa::tusdc {
    use aptos_framework::fungible_asset::{Self, MintRef};
    use aptos_framework::object;
    use aptos_framework::primary_fungible_store;
    use std::option;
    use std::string::utf8;

    const SEED: vector<u8> = b"TUSDC";

    struct Refs has key { mint: MintRef }

    fun init_module(admin: &signer) {
        let ctor = &object::create_named_object(admin, SEED);
        primary_fungible_store::create_primary_store_enabled_fungible_asset(
            ctor, option::none(), utf8(b"Test USD Coin"), utf8(b"USDC"), 6, utf8(b""), utf8(b""),
        );
        let mint = fungible_asset::generate_mint_ref(ctor);
        move_to(&object::generate_signer(ctor), Refs { mint });
    }

    #[view]
    public fun metadata(): address { object::create_object_address(&@test_fa, SEED) }

    /// Anyone may mint on localnet. Never deploy this anywhere else.
    public entry fun mint(_caller: &signer, to: address, amount: u64) acquires Refs {
        let refs = borrow_global<Refs>(metadata());
        primary_fungible_store::mint(&refs.mint, to, amount);
    }
}

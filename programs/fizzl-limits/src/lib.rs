//! fizzl-limits: owner-signed spending limits for a Metaplex Core agent wallet, enforced on chain.
//!
//! Metaplex lets an agent's owner hand an *executive* the right to run Core `ExecuteV1` for the agent's asset
//! (mpl-agent-tools `DelegateExecutionV1`). That right has no amount or seller limit of its own. Here the executive is
//! a PDA of this program (seeds `["executive"]`): no private key for it exists, so the only way to spend from the agent
//! wallet through the delegation is this program's `pay`, and `pay` only signs inside the owner's policy:
//!
//! - at most `max_per_payment` per payment and `max_per_day` per UTC day, in one mint;
//! - only to the token accounts the owner listed (up to 4 sellers);
//! - only when the agent's own runtime key (`agent_key`, a hot key) asks.
//!
//! A leaked agent key can therefore spend at most the day limit, and only to the owner's sellers. The owner changes
//! the policy (`update_policy`), closes it (`close_policy`), or revokes the delegation in Metaplex.
//!
//! Instructions (first byte):
//! - 0 `register`: create the executive's Metaplex profile (CPI RegisterExecutiveV1, signed by the PDA). Once.
//! - 1 `init_policy`: the asset's owner writes the policy PDA `["policy", asset]`.
//! - 2 `update_policy`: the owner changes limits, sellers or agent key (the day's spending is kept).
//! - 3 `close_policy`: the owner closes the policy; `pay` is impossible after it.
//! - 4 `pay(amount)`: check the policy, then Core `ExecuteV1` around `transferChecked`, signed by the executive PDA.
//!   With a v2 policy the data also carries a Merkle proof that the destination is on the owner's seller list.
//! - 5 `init_policy_v2`: like `init_policy`, but the owner signs a Merkle root of any number of seller token accounts
//!   (up to 2^16) instead of a list of four. Same PDA, version byte 2, 198 bytes. v1 policies are not touched.
//! - 6 `update_policy_v2`: the owner changes a v2 policy's limits, seller root or agent key.
//!
//! The live seller list (v3). In v1 and v2 the owner's list stands still: a seller that goes bad stays on it until the
//! owner signs a new one. A v3 policy names a *list account* instead. Its updater publishes a new Merkle root whenever
//! the tests of the sellers change, and `pay` reads the root of that moment, so a seller that drops off the list is
//! refused for every agent that follows it, also when the agent's key is stolen. The owner still sets the amounts and
//! how old the list may be; a list that is older, or paused, pays nobody (fail closed). The list never holds money and
//! its updater can't pay: only the agent key asks.
//! - 7 `init_list(id, root, total)`: anyone creates their own list PDA `["list", admin, id]` and names its updater.
//! - 8 `publish_list(sequence, root, total)`: the updater replaces the root; the time comes from the Clock.
//! - 9 `set_list_updater`: the admin (a cold key) replaces the updater (the robot's hot key); pauses the list.
//! - 10 `init_policy_v3`, 11 `update_policy_v3`: limits, the list account and the list's maximum age.
#![allow(unexpected_cfgs)]

use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    hash::hashv,
    instruction::{AccountMeta, Instruction},
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    sysvar::{clock::Clock, rent::Rent, Sysvar},
};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub const CORE: Pubkey = pubkey!("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
pub const AGENT_TOOLS: Pubkey = pubkey!("TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S");
pub const TOKEN: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const SYSTEM: Pubkey = pubkey!("11111111111111111111111111111111");

pub const EXECUTIVE_SEED: &[u8] = b"executive";
pub const POLICY_SEED: &[u8] = b"policy";
pub const LIST_SEED: &[u8] = b"list";
pub const MAX_SELLERS: usize = 4;

// Policy account layout (fixed size).
const VERSION: usize = 0; // u8 = 1
const BUMP: usize = 1; // u8
const OWNER: usize = 2; // 32
const ASSET: usize = 34; // 32
const AGENT_KEY: usize = 66; // 32
const MINT: usize = 98; // 32
const MAX_PAYMENT: usize = 130; // u64
const MAX_DAY: usize = 138; // u64
const DAY: usize = 146; // i64, UTC day number of `spent`
const SPENT: usize = 154; // u64
const SELLER_COUNT: usize = 162; // u8
const SELLERS: usize = 163; // 4 x 32
pub const POLICY_LEN: usize = SELLERS + MAX_SELLERS * 32; // 291

// Policy v2 (version byte 2): the first 162 bytes are the v1 layout up to `spent`; then a Merkle root of the seller
// token accounts and how many there are. A v1 reader rejects it on version and size (fail closed).
const SELLERS_ROOT: usize = 162; // 32
const SELLER_TOTAL: usize = 194; // u32, the number of sellers under the root (shown, not trusted by `pay`)
pub const POLICY_V2_LEN: usize = SELLER_TOTAL + 4; // 198

// Policy v3 (version byte 3): the first 162 bytes as v1; then the live seller list the owner follows and how old its
// last update may be. Another size again, so v1 and v2 readers reject it.
const LIST: usize = 162; // 32
const MAX_AGE: usize = 194; // i64, seconds
pub const POLICY_V3_LEN: usize = MAX_AGE + 8; // 202
/// The maximum age an owner can choose: an hour to 30 days.
pub const MIN_MAX_AGE: i64 = 3_600;
pub const MAX_MAX_AGE: i64 = 30 * 86_400;

// A live seller list. Its size differs from every policy's and its first byte is no policy version.
const L_TAG: usize = 0; // u8 = b'L'
const L_BUMP: usize = 1; // u8
const L_ID: usize = 2; // u8, so one admin can run several lists
const L_ADMIN: usize = 3; // 32
const L_UPDATER: usize = 35; // 32
const L_ROOT: usize = 67; // 32
const L_TOTAL: usize = 99; // u32, sellers under the root; 0 = paused
const L_SEQUENCE: usize = 103; // u64, +1 per publish
const L_UPDATED: usize = 111; // i64, unix time of the last publish, from the Clock
pub const LIST_LEN: usize = L_UPDATED + 8; // 119
pub const LIST_TAG: u8 = b'L';

/// Longest proof `pay` accepts: 16 levels, 65,536 sellers.
pub const MAX_PROOF: usize = 16;

/// Merkle leaf of a seller token account: sha256(0x00 || account).
pub fn seller_leaf(seller: &Pubkey) -> [u8; 32] {
    hashv(&[&[0u8], seller.as_ref()]).to_bytes()
}

/// Inner node: sha256(0x01 || lower || higher), the pair sorted so a proof needs no left/right flags. The 0x00 / 0x01
/// prefixes keep a leaf from passing as a node.
pub fn merkle_node(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    hashv(&[&[1u8], lo, hi]).to_bytes()
}

/// Root of a seller list, built the same way a proof is checked (odd node at a level is carried up unchanged).
pub fn sellers_root(sellers: &[Pubkey]) -> [u8; 32] {
    let mut level: Vec<[u8; 32]> = sellers.iter().map(seller_leaf).collect();
    while level.len() > 1 {
        level = level.chunks(2).map(|c| if c.len() == 2 { merkle_node(&c[0], &c[1]) } else { c[0] }).collect();
    }
    level.first().copied().unwrap_or([0u8; 32])
}

/// Proof for `sellers[index]`, in the order `pay` folds it.
pub fn seller_proof(sellers: &[Pubkey], index: usize) -> Vec<[u8; 32]> {
    let mut level: Vec<[u8; 32]> = sellers.iter().map(seller_leaf).collect();
    let mut i = index;
    let mut proof = Vec::new();
    while level.len() > 1 {
        let sibling = i ^ 1;
        if sibling < level.len() {
            proof.push(level[sibling]);
        }
        level = level.chunks(2).map(|c| if c.len() == 2 { merkle_node(&c[0], &c[1]) } else { c[0] }).collect();
        i /= 2;
    }
    proof
}

fn on_root(root: &[u8], seller: &Pubkey, proof: &[[u8; 32]]) -> bool {
    let mut h = seller_leaf(seller);
    for p in proof {
        h = merkle_node(&h, p);
    }
    h[..] == root[..32]
}

/// Custom errors (`custom program error: 0x4c1n` in a failed transaction).
#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitError {
    // 0x4c10 + n ("L" for limits): a range of our own, so a refusal can't be mistaken for a token program error
    // (SPL Token's InsufficientFunds is also custom error 1).
    OverPaymentLimit = 0x4c11,
    OverDayLimit = 0x4c12,
    SellerNotAllowed = 0x4c13,
    WrongMint = 0x4c14,
    NotAgentKey = 0x4c15,
    NotOwner = 0x4c16,
    BadAccount = 0x4c17,
    BadData = 0x4c18,
    PolicyClosed = 0x4c19,
    ListStale = 0x4c1a,
    ListPaused = 0x4c1b,
    NotListKey = 0x4c1c,
}

impl From<LimitError> for ProgramError {
    fn from(e: LimitError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

fn fail(e: LimitError, what: &str) -> ProgramResult {
    msg!("fizzl-limits: {}", what);
    Err(e.into())
}

fn key_at(data: &[u8], at: usize) -> Pubkey {
    let mut k = [0u8; 32];
    k.copy_from_slice(&data[at..at + 32]);
    Pubkey::new_from_array(k)
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&data[at..at + 8]);
    u64::from_le_bytes(b)
}

fn i64_at(data: &[u8], at: usize) -> i64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&data[at..at + 8]);
    i64::from_le_bytes(b)
}

/// The limits an owner signs: per payment, per day and up to four seller token accounts.
#[derive(Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_per_payment: u64,
    pub max_per_day: u64,
    pub sellers: Vec<Pubkey>,
}

/// `max_per_payment u64, max_per_day u64, n u8, n x 32-byte seller token accounts`.
pub fn parse_limits(data: &[u8]) -> Result<Limits, ProgramError> {
    if data.len() < 17 {
        return Err(LimitError::BadData.into());
    }
    let max_per_payment = u64_at(data, 0);
    let max_per_day = u64_at(data, 8);
    let n = data[16] as usize;
    if n == 0 || n > MAX_SELLERS || data.len() != 17 + n * 32 || max_per_payment == 0 || max_per_day < max_per_payment {
        return Err(LimitError::BadData.into());
    }
    let sellers = (0..n).map(|i| key_at(data, 17 + i * 32)).collect();
    Ok(Limits { max_per_payment, max_per_day, sellers })
}

fn write_limits(d: &mut [u8], limits: &Limits) {
    d[MAX_PAYMENT..MAX_PAYMENT + 8].copy_from_slice(&limits.max_per_payment.to_le_bytes());
    d[MAX_DAY..MAX_DAY + 8].copy_from_slice(&limits.max_per_day.to_le_bytes());
    d[SELLER_COUNT] = limits.sellers.len() as u8;
    d[SELLERS..POLICY_LEN].fill(0);
    for (i, s) in limits.sellers.iter().enumerate() {
        d[SELLERS + i * 32..SELLERS + (i + 1) * 32].copy_from_slice(s.as_ref());
    }
}

/// The v2 limits: per payment, per day, the Merkle root of the seller token accounts and how many sit under it.
#[derive(Debug, PartialEq, Eq)]
pub struct LimitsV2 {
    pub max_per_payment: u64,
    pub max_per_day: u64,
    pub sellers_root: [u8; 32],
    pub seller_total: u32,
}

/// `max_per_payment u64, max_per_day u64, sellers_root [32], seller_total u32` (52 bytes).
pub fn parse_limits_v2(data: &[u8]) -> Result<LimitsV2, ProgramError> {
    if data.len() != 52 {
        return Err(LimitError::BadData.into());
    }
    let max_per_payment = u64_at(data, 0);
    let max_per_day = u64_at(data, 8);
    let mut sellers_root = [0u8; 32];
    sellers_root.copy_from_slice(&data[16..48]);
    let mut t = [0u8; 4];
    t.copy_from_slice(&data[48..52]);
    let seller_total = u32::from_le_bytes(t);
    if max_per_payment == 0 || max_per_day < max_per_payment || sellers_root == [0u8; 32] || seller_total == 0 || seller_total > 1 << MAX_PROOF {
        return Err(LimitError::BadData.into());
    }
    Ok(LimitsV2 { max_per_payment, max_per_day, sellers_root, seller_total })
}

fn write_limits_v2(d: &mut [u8], limits: &LimitsV2) {
    d[MAX_PAYMENT..MAX_PAYMENT + 8].copy_from_slice(&limits.max_per_payment.to_le_bytes());
    d[MAX_DAY..MAX_DAY + 8].copy_from_slice(&limits.max_per_day.to_le_bytes());
    d[SELLERS_ROOT..SELLERS_ROOT + 32].copy_from_slice(&limits.sellers_root);
    d[SELLER_TOTAL..SELLER_TOTAL + 4].copy_from_slice(&limits.seller_total.to_le_bytes());
}

/// The v3 limits: per payment, per day and how old the live list may be (the list itself is an account).
#[derive(Debug, PartialEq, Eq)]
pub struct LimitsV3 {
    pub max_per_payment: u64,
    pub max_per_day: u64,
    pub max_age: i64,
}

/// `max_per_payment u64, max_per_day u64, max_age i64` (24 bytes).
pub fn parse_limits_v3(data: &[u8]) -> Result<LimitsV3, ProgramError> {
    if data.len() != 24 {
        return Err(LimitError::BadData.into());
    }
    let limits = LimitsV3 { max_per_payment: u64_at(data, 0), max_per_day: u64_at(data, 8), max_age: i64_at(data, 16) };
    if limits.max_per_payment == 0 || limits.max_per_day < limits.max_per_payment || !(MIN_MAX_AGE..=MAX_MAX_AGE).contains(&limits.max_age) {
        return Err(LimitError::BadData.into());
    }
    Ok(limits)
}

fn write_limits_v3(d: &mut [u8], limits: &LimitsV3, list: &Pubkey) {
    d[MAX_PAYMENT..MAX_PAYMENT + 8].copy_from_slice(&limits.max_per_payment.to_le_bytes());
    d[MAX_DAY..MAX_DAY + 8].copy_from_slice(&limits.max_per_day.to_le_bytes());
    d[LIST..LIST + 32].copy_from_slice(list.as_ref());
    d[MAX_AGE..MAX_AGE + 8].copy_from_slice(&limits.max_age.to_le_bytes());
}

/// `root [32], total u32`. An empty root goes with total 0 (the list is paused), and only with it.
pub fn parse_list_root(data: &[u8]) -> Result<([u8; 32], u32), ProgramError> {
    if data.len() != 36 {
        return Err(LimitError::BadData.into());
    }
    let mut root = [0u8; 32];
    root.copy_from_slice(&data[..32]);
    let mut t = [0u8; 4];
    t.copy_from_slice(&data[32..36]);
    let total = u32::from_le_bytes(t);
    if (root == [0u8; 32]) != (total == 0) || total > 1 << MAX_PROOF {
        return Err(LimitError::BadData.into());
    }
    Ok((root, total))
}

fn write_list_root(d: &mut [u8], root: &[u8; 32], total: u32, sequence: u64, now: i64) {
    d[L_ROOT..L_ROOT + 32].copy_from_slice(root);
    d[L_TOTAL..L_TOTAL + 4].copy_from_slice(&total.to_le_bytes());
    d[L_SEQUENCE..L_SEQUENCE + 8].copy_from_slice(&sequence.to_le_bytes());
    d[L_UPDATED..L_UPDATED + 8].copy_from_slice(&now.to_le_bytes());
}

/// What `pay` decides, without touching accounts (also used by the tests).
/// Returns the new (day, spent) to store.
pub fn check_payment(policy: &[u8], amount: u64, destination: &Pubkey, mint: &Pubkey, today: i64) -> Result<(i64, u64), LimitError> {
    if policy.len() != POLICY_LEN || policy[VERSION] != 1 {
        return Err(LimitError::PolicyClosed);
    }
    if key_at(policy, MINT) != *mint {
        return Err(LimitError::WrongMint);
    }
    let n = (policy[SELLER_COUNT] as usize).min(MAX_SELLERS);
    if !(0..n).any(|i| key_at(policy, SELLERS + i * 32) == *destination) {
        return Err(LimitError::SellerNotAllowed);
    }
    check_amount(policy, amount, today)
}

/// The v2 check: the destination must be under the owner's seller root (proof), the rest as v1.
pub fn check_payment_v2(policy: &[u8], amount: u64, destination: &Pubkey, mint: &Pubkey, today: i64, proof: &[[u8; 32]]) -> Result<(i64, u64), LimitError> {
    if policy.len() != POLICY_V2_LEN || policy[VERSION] != 2 {
        return Err(LimitError::PolicyClosed);
    }
    if key_at(policy, MINT) != *mint {
        return Err(LimitError::WrongMint);
    }
    if proof.len() > MAX_PROOF || !on_root(&policy[SELLERS_ROOT..SELLERS_ROOT + 32], destination, proof) {
        return Err(LimitError::SellerNotAllowed);
    }
    check_amount(policy, amount, today)
}

/// The v3 check: the list the owner follows is fresh and not paused, and the destination is under its root right now.
/// The caller has checked that `list` is the account the policy names.
pub fn check_payment_v3(policy: &[u8], list: &[u8], amount: u64, destination: &Pubkey, mint: &Pubkey, now: i64, proof: &[[u8; 32]]) -> Result<(i64, u64), LimitError> {
    if policy.len() != POLICY_V3_LEN || policy[VERSION] != 3 {
        return Err(LimitError::PolicyClosed);
    }
    if list.len() != LIST_LEN || list[L_TAG] != LIST_TAG {
        return Err(LimitError::BadAccount);
    }
    if key_at(policy, MINT) != *mint {
        return Err(LimitError::WrongMint);
    }
    // Both times come from the Clock sysvar; one from the future counts as age 0.
    if now.saturating_sub(i64_at(list, L_UPDATED)) > i64_at(policy, MAX_AGE) {
        return Err(LimitError::ListStale);
    }
    if list[L_TOTAL..L_TOTAL + 4] == [0u8; 4] {
        return Err(LimitError::ListPaused);
    }
    if proof.len() > MAX_PROOF || !on_root(&list[L_ROOT..L_ROOT + 32], destination, proof) {
        return Err(LimitError::SellerNotAllowed);
    }
    check_amount(policy, amount, now.div_euclid(86_400))
}

fn check_amount(policy: &[u8], amount: u64, today: i64) -> Result<(i64, u64), LimitError> {
    if amount == 0 || amount > u64_at(policy, MAX_PAYMENT) {
        return Err(LimitError::OverPaymentLimit);
    }
    let spent = if i64_at(policy, DAY) == today { u64_at(policy, SPENT) } else { 0 };
    let total = spent.checked_add(amount).ok_or(LimitError::OverDayLimit)?;
    if total > u64_at(policy, MAX_DAY) {
        return Err(LimitError::OverDayLimit);
    }
    Ok((today, total))
}

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&tag, rest) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => register(program_id, accounts),
        1 => init_policy(program_id, accounts, rest, 1),
        2 => update_policy(program_id, accounts, rest),
        3 => close_policy(program_id, accounts),
        4 => pay(program_id, accounts, rest),
        5 => init_policy(program_id, accounts, rest, 2),
        6 => update_policy_v2(program_id, accounts, rest),
        7 => init_list(program_id, accounts, rest),
        8 => publish_list(program_id, accounts, rest),
        9 => set_list_updater(program_id, accounts),
        10 => init_policy(program_id, accounts, rest, 3),
        11 => update_policy_v3(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn executive(program_id: &Pubkey, account: &AccountInfo) -> Result<u8, ProgramError> {
    let (pda, bump) = Pubkey::find_program_address(&[EXECUTIVE_SEED], program_id);
    if *account.key != pda {
        msg!("fizzl-limits: not the executive PDA");
        return Err(LimitError::BadAccount.into());
    }
    Ok(bump)
}

/// 0 register: [executive PDA, executive profile (w), payer (s, w), agent tools program, system program]
fn register(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [exec, profile, payer, tools, system, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let bump = executive(program_id, exec)?;
    if *tools.key != AGENT_TOOLS || *system.key != SYSTEM {
        return fail(LimitError::BadAccount, "wrong program account");
    }
    let ix = Instruction {
        program_id: AGENT_TOOLS,
        accounts: vec![
            AccountMeta::new(*profile.key, false),
            AccountMeta::new(*payer.key, true),
            AccountMeta::new_readonly(*exec.key, true),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: vec![0, 0, 0, 0, 0, 0, 0, 0],
    };
    invoke_signed(&ix, &[profile.clone(), payer.clone(), exec.clone(), system.clone(), tools.clone()], &[&[EXECUTIVE_SEED, &[bump]]])
}

/// The asset's owner, read from the Core asset account (Key::AssetV1 = 1, then the owner).
fn asset_owner(asset: &AccountInfo) -> Result<Pubkey, ProgramError> {
    let d = asset.try_borrow_data()?;
    if *asset.owner != CORE || d.len() < 33 || d[0] != 1 {
        msg!("fizzl-limits: not a Core asset");
        return Err(LimitError::BadAccount.into());
    }
    Ok(key_at(&d, 1))
}

fn policy_pda(program_id: &Pubkey, asset: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POLICY_SEED, asset.as_ref()], program_id)
}

/// Create a PDA of this program at `target`, `len` bytes, rent paid by `payer`. The caller has checked the address.
fn create_pda<'a>(program_id: &Pubkey, payer: &AccountInfo<'a>, target: &AccountInfo<'a>, system: &AccountInfo<'a>, len: usize, seeds: &[&[u8]]) -> ProgramResult {
    let lamports = Rent::get()?.minimum_balance(len);
    if target.lamports() == 0 {
        // System CreateAccount: u32 0, lamports, space, owner.
        let mut create = Vec::with_capacity(52);
        create.extend_from_slice(&0u32.to_le_bytes());
        create.extend_from_slice(&lamports.to_le_bytes());
        create.extend_from_slice(&(len as u64).to_le_bytes());
        create.extend_from_slice(program_id.as_ref());
        let ix = Instruction {
            program_id: SYSTEM,
            accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*target.key, true)],
            data: create,
        };
        invoke_signed(&ix, &[payer.clone(), target.clone(), system.clone()], &[seeds])?;
    } else {
        // Someone sent lamports to the address first (CreateAccount would fail on it): top it up to rent,
        // then Allocate + Assign, both signed by the PDA. Only a plain, empty system account qualifies.
        if *target.owner != SYSTEM || target.data_len() != 0 {
            return fail(LimitError::BadAccount, "address is in use");
        }
        let short = lamports.saturating_sub(target.lamports());
        if short > 0 {
            let mut transfer = Vec::with_capacity(12);
            transfer.extend_from_slice(&2u32.to_le_bytes());
            transfer.extend_from_slice(&short.to_le_bytes());
            let ix = Instruction {
                program_id: SYSTEM,
                accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*target.key, false)],
                data: transfer,
            };
            invoke_signed(&ix, &[payer.clone(), target.clone(), system.clone()], &[])?;
        }
        let mut allocate = Vec::with_capacity(12);
        allocate.extend_from_slice(&8u32.to_le_bytes());
        allocate.extend_from_slice(&(len as u64).to_le_bytes());
        invoke_signed(
            &Instruction { program_id: SYSTEM, accounts: vec![AccountMeta::new(*target.key, true)], data: allocate },
            &[target.clone(), system.clone()],
            &[seeds],
        )?;
        let mut assign = Vec::with_capacity(36);
        assign.extend_from_slice(&1u32.to_le_bytes());
        assign.extend_from_slice(program_id.as_ref());
        invoke_signed(
            &Instruction { program_id: SYSTEM, accounts: vec![AccountMeta::new(*target.key, true)], data: assign },
            &[target.clone(), system.clone()],
            &[seeds],
        )?;
    }
    Ok(())
}

/// 1 init_policy (v1), 5 init_policy_v2 and 10 init_policy_v3: [policy (w), owner (s, w), asset, agent key, mint,
/// system program, v3: list]; data = limits (v1: up to four sellers; v2: a seller root; v3: the list's maximum age).
fn init_policy(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8], version: u8) -> ProgramResult {
    let [policy, owner, asset, agent, mint, system, more @ ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    enum New {
        V1(Limits),
        V2(LimitsV2),
        V3(LimitsV3, Pubkey),
    }
    let (new, len) = match version {
        1 => (New::V1(parse_limits(data)?), POLICY_LEN),
        2 => (New::V2(parse_limits_v2(data)?), POLICY_V2_LEN),
        _ => {
            let list = more.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
            is_list(program_id, list)?;
            (New::V3(parse_limits_v3(data)?, *list.key), POLICY_V3_LEN)
        }
    };
    if !owner.is_signer || asset_owner(asset)? != *owner.key {
        return fail(LimitError::NotOwner, "the asset's owner must sign");
    }
    if *mint.owner != TOKEN && *mint.owner != TOKEN_2022 {
        return fail(LimitError::WrongMint, "not a token mint");
    }
    let (pda, bump) = policy_pda(program_id, asset.key);
    if *policy.key != pda || *system.key != SYSTEM {
        return fail(LimitError::BadAccount, "wrong policy or system account");
    }
    if *policy.owner == *program_id {
        return fail(LimitError::BadAccount, "policy exists: use update_policy");
    }
    create_pda(program_id, owner, policy, system, len, &[POLICY_SEED, asset.key.as_ref(), &[bump]])?;
    let mut d = policy.try_borrow_mut_data()?;
    d[VERSION] = version;
    d[BUMP] = bump;
    d[OWNER..OWNER + 32].copy_from_slice(owner.key.as_ref());
    d[ASSET..ASSET + 32].copy_from_slice(asset.key.as_ref());
    d[AGENT_KEY..AGENT_KEY + 32].copy_from_slice(agent.key.as_ref());
    d[MINT..MINT + 32].copy_from_slice(mint.key.as_ref());
    match new {
        New::V1(limits) => {
            write_limits(&mut d, &limits);
            msg!("fizzl-limits: policy set, {} per payment, {} per day, {} seller(s)", limits.max_per_payment, limits.max_per_day, limits.sellers.len());
        }
        New::V2(limits) => {
            write_limits_v2(&mut d, &limits);
            msg!("fizzl-limits: policy v2 set, {} per payment, {} per day, {} seller(s) under the root", limits.max_per_payment, limits.max_per_day, limits.seller_total);
        }
        New::V3(limits, list) => {
            write_limits_v3(&mut d, &limits, &list);
            msg!("fizzl-limits: policy v3 set, {} per payment, {} per day, follows a live seller list", limits.max_per_payment, limits.max_per_day);
        }
    }
    Ok(())
}

fn owned_policy<'a>(program_id: &Pubkey, policy: &AccountInfo<'a>, owner: &AccountInfo<'a>, lens: &[usize]) -> ProgramResult {
    if policy.owner != program_id || !lens.contains(&policy.data_len()) {
        return fail(LimitError::BadAccount, "not a policy account");
    }
    let d = policy.try_borrow_data()?;
    if !owner.is_signer || key_at(&d, OWNER) != *owner.key {
        return fail(LimitError::NotOwner, "the policy's owner must sign");
    }
    Ok(())
}

/// 2 update_policy: [policy (w), owner (s), agent key]; data = limits. The day's spending is kept.
fn update_policy(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [policy, owner, agent, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let limits = parse_limits(data)?;
    owned_policy(program_id, policy, owner, &[POLICY_LEN])?;
    let mut d = policy.try_borrow_mut_data()?;
    d[AGENT_KEY..AGENT_KEY + 32].copy_from_slice(agent.key.as_ref());
    write_limits(&mut d, &limits);
    msg!("fizzl-limits: policy updated");
    Ok(())
}

/// 6 update_policy_v2: [policy (w), owner (s), agent key]; data = v2 limits. The day's spending is kept.
fn update_policy_v2(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [policy, owner, agent, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let limits = parse_limits_v2(data)?;
    owned_policy(program_id, policy, owner, &[POLICY_V2_LEN])?;
    let mut d = policy.try_borrow_mut_data()?;
    d[AGENT_KEY..AGENT_KEY + 32].copy_from_slice(agent.key.as_ref());
    write_limits_v2(&mut d, &limits);
    msg!("fizzl-limits: policy v2 updated");
    Ok(())
}

/// 11 update_policy_v3: [policy (w), owner (s), agent key, list]; data = v3 limits. The day's spending is kept.
fn update_policy_v3(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [policy, owner, agent, list, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let limits = parse_limits_v3(data)?;
    owned_policy(program_id, policy, owner, &[POLICY_V3_LEN])?;
    is_list(program_id, list)?;
    let mut d = policy.try_borrow_mut_data()?;
    d[AGENT_KEY..AGENT_KEY + 32].copy_from_slice(agent.key.as_ref());
    write_limits_v3(&mut d, &limits, list.key);
    msg!("fizzl-limits: policy v3 updated");
    Ok(())
}

/// A live seller list of this program. Only `init_list` creates accounts of this size with this tag.
fn is_list(program_id: &Pubkey, list: &AccountInfo) -> ProgramResult {
    if list.owner != program_id || list.data_len() != LIST_LEN || list.try_borrow_data()?[L_TAG] != LIST_TAG {
        return fail(LimitError::BadAccount, "not a seller list");
    }
    Ok(())
}

/// 7 init_list: [list (w), admin (s, w), updater, system program]; data = id u8, root [32], total u32.
fn init_list(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [list, admin, updater, system, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    let (&id, rest) = data.split_first().ok_or(LimitError::BadData)?;
    let (root, total) = parse_list_root(rest)?;
    if !admin.is_signer {
        return fail(LimitError::NotListKey, "the list's admin must sign");
    }
    let (pda, bump) = Pubkey::find_program_address(&[LIST_SEED, admin.key.as_ref(), &[id]], program_id);
    if *list.key != pda || *system.key != SYSTEM {
        return fail(LimitError::BadAccount, "wrong list or system account");
    }
    if *list.owner == *program_id {
        return fail(LimitError::BadAccount, "list exists: use publish_list");
    }
    create_pda(program_id, admin, list, system, LIST_LEN, &[LIST_SEED, admin.key.as_ref(), &[id], &[bump]])?;
    let mut d = list.try_borrow_mut_data()?;
    d[L_TAG] = LIST_TAG;
    d[L_BUMP] = bump;
    d[L_ID] = id;
    d[L_ADMIN..L_ADMIN + 32].copy_from_slice(admin.key.as_ref());
    d[L_UPDATER..L_UPDATER + 32].copy_from_slice(updater.key.as_ref());
    write_list_root(&mut d, &root, total, 1, Clock::get()?.unix_timestamp);
    msg!("fizzl-limits: list created, {} seller(s)", total);
    Ok(())
}

/// 8 publish_list: [list (w), updater (s)]; data = sequence u64, root [32], total u32. The sequence must be the next
/// one, so two publishers (or a late transaction) can't put an older list over a newer one. Total 0 pauses the list.
fn publish_list(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [list, updater, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    if data.len() != 44 {
        return Err(LimitError::BadData.into());
    }
    let sequence = u64_at(data, 0);
    let (root, total) = parse_list_root(&data[8..])?;
    is_list(program_id, list)?;
    let mut d = list.try_borrow_mut_data()?;
    if !updater.is_signer || key_at(&d, L_UPDATER) != *updater.key {
        return fail(LimitError::NotListKey, "the list's updater must sign");
    }
    if Some(sequence) != u64_at(&d, L_SEQUENCE).checked_add(1) {
        return fail(LimitError::BadData, "not the next sequence number");
    }
    write_list_root(&mut d, &root, total, sequence, Clock::get()?.unix_timestamp);
    msg!("fizzl-limits: list {} published, {} seller(s)", sequence, total);
    Ok(())
}

/// 9 set_list_updater: [list (w), admin (s), new updater]. The admin's way out when the updater's hot key leaks. The
/// list is paused with it: the last root may be the thief's. It opens again with the new updater's first publish.
fn set_list_updater(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [list, admin, updater, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    is_list(program_id, list)?;
    let mut d = list.try_borrow_mut_data()?;
    if !admin.is_signer || key_at(&d, L_ADMIN) != *admin.key {
        return fail(LimitError::NotListKey, "the list's admin must sign");
    }
    d[L_UPDATER..L_UPDATER + 32].copy_from_slice(updater.key.as_ref());
    d[L_ROOT..L_TOTAL + 4].fill(0);
    msg!("fizzl-limits: list updater replaced, list paused");
    Ok(())
}

/// 3 close_policy: [policy (w), owner (s, w)]. Rent goes back to the owner; the account is emptied.
fn close_policy(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [policy, owner, ..] = accounts else { return Err(ProgramError::NotEnoughAccountKeys) };
    owned_policy(program_id, policy, owner, &[POLICY_LEN, POLICY_V2_LEN, POLICY_V3_LEN])?;
    let lamports = policy.lamports();
    **owner.try_borrow_mut_lamports()? += lamports;
    **policy.try_borrow_mut_lamports()? = 0;
    policy.try_borrow_mut_data()?.fill(0);
    policy.resize(0)?;
    msg!("fizzl-limits: policy closed");
    Ok(())
}

/// 4 pay(amount u64) for a v1 policy; pay(amount u64, n u8, n x 32-byte proof) for a v2 policy:
/// [policy (w), agent key (s), executive PDA, Core program, asset (w), asset signer, payer (s, w), system program,
///  token program, execution delegate record, source token account (w), mint, destination token account (w), v3: list]
/// A v3 policy takes the v2 data; the proof is against the list's current root.
fn pay(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let [policy, agent, exec, core, asset, asset_signer, payer, system, token, record, source, mint, destination, more @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let v2 = policy.data_len() == POLICY_V2_LEN;
    let v3 = policy.data_len() == POLICY_V3_LEN;
    let proof: Vec<[u8; 32]> = if v2 || v3 {
        let n = *data.get(8).ok_or(LimitError::BadData)? as usize;
        if n > MAX_PROOF || data.len() != 9 + n * 32 {
            return Err(LimitError::BadData.into());
        }
        data[9..].chunks(32).map(|c| { let mut a = [0u8; 32]; a.copy_from_slice(c); a }).collect()
    } else {
        if data.len() != 8 {
            return Err(LimitError::BadData.into());
        }
        Vec::new()
    };
    let amount = u64_at(data, 0);
    let bump = executive(program_id, exec)?;
    if *core.key != CORE || *system.key != SYSTEM || (*token.key != TOKEN && *token.key != TOKEN_2022) {
        return fail(LimitError::BadAccount, "wrong program account");
    }
    if policy.owner != program_id || !(policy.data_len() == POLICY_LEN || v2 || v3) || *policy.key != policy_pda(program_id, asset.key).0 {
        return fail(LimitError::BadAccount, "not this asset's policy");
    }
    if *mint.owner != *token.key || mint.data_len() < 45 {
        return fail(LimitError::WrongMint, "mint not of this token program");
    }
    let decimals = mint.try_borrow_data()?[44];
    let now = Clock::get()?.unix_timestamp;
    let today = now.div_euclid(86_400);
    // Checked before the policy is borrowed: the policy itself posing as the list is then refused like any other account.
    let list = if v3 {
        let list = more.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        is_list(program_id, list)?;
        Some(list)
    } else {
        None
    };
    {
        let mut d = policy.try_borrow_mut_data()?;
        if key_at(&d, ASSET) != *asset.key {
            return fail(LimitError::BadAccount, "policy is for another asset");
        }
        if !agent.is_signer || key_at(&d, AGENT_KEY) != *agent.key {
            return fail(LimitError::NotAgentKey, "the agent key must sign");
        }
        let checked = if let Some(list) = list {
            if key_at(&d, LIST) != *list.key {
                return fail(LimitError::BadAccount, "not the list this policy follows");
            }
            let l = list.try_borrow_data()?;
            check_payment_v3(&d, &l, amount, destination.key, mint.key, now, &proof)
        } else if v2 { check_payment_v2(&d, amount, destination.key, mint.key, today, &proof) } else { check_payment(&d, amount, destination.key, mint.key, today) };
        match checked {
            Ok((day, spent)) => {
                d[DAY..DAY + 8].copy_from_slice(&day.to_le_bytes());
                d[SPENT..SPENT + 8].copy_from_slice(&spent.to_le_bytes());
            }
            Err(e) => {
                return fail(e, match e {
                    LimitError::OverPaymentLimit => "over the per-payment limit",
                    LimitError::OverDayLimit => "over the day limit",
                    LimitError::SellerNotAllowed if v3 => "seller not on the live list",
                    LimitError::SellerNotAllowed => "seller not on the owner's list",
                    LimitError::WrongMint => "not the policy's token",
                    LimitError::ListStale => "the seller list is too old",
                    LimitError::ListPaused => "the seller list is paused",
                    _ => "policy closed",
                })
            }
        }
    }
    // transferChecked: 12, amount, decimals; accounts source, mint, destination, authority (the asset signer).
    let mut inner = Vec::with_capacity(10);
    inner.push(12u8);
    inner.extend_from_slice(&amount.to_le_bytes());
    inner.push(decimals);
    // Core ExecuteV1: 31, u32 length, the inner data. Remaining accounts: the delegate record first (Core reads and
    // strips it), then the inner instruction's accounts.
    let mut exec_data = Vec::with_capacity(15);
    exec_data.push(31u8);
    exec_data.extend_from_slice(&(inner.len() as u32).to_le_bytes());
    exec_data.extend_from_slice(&inner);
    let ix = Instruction {
        program_id: CORE,
        accounts: vec![
            AccountMeta::new(*asset.key, false),
            AccountMeta::new_readonly(CORE, false), // no collection
            AccountMeta::new_readonly(*asset_signer.key, false),
            AccountMeta::new(*payer.key, true),
            AccountMeta::new_readonly(*exec.key, true),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(*token.key, false),
            AccountMeta::new_readonly(*record.key, false),
            AccountMeta::new(*source.key, false),
            AccountMeta::new_readonly(*mint.key, false),
            AccountMeta::new(*destination.key, false),
            AccountMeta::new_readonly(*asset_signer.key, false),
        ],
        data: exec_data,
    };
    invoke_signed(
        &ix,
        &[asset.clone(), core.clone(), asset_signer.clone(), payer.clone(), exec.clone(), system.clone(), token.clone(), record.clone(), source.clone(), mint.clone(), destination.clone()],
        &[&[EXECUTIVE_SEED, &[bump]]],
    )?;
    msg!("fizzl-limits: paid {} within the owner's limits", amount);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(max_payment: u64, max_day: u64, sellers: &[Pubkey], mint: &Pubkey, day: i64, spent: u64) -> Vec<u8> {
        let mut d = vec![0u8; POLICY_LEN];
        d[VERSION] = 1;
        d[MINT..MINT + 32].copy_from_slice(mint.as_ref());
        write_limits(&mut d, &Limits { max_per_payment: max_payment, max_per_day: max_day, sellers: sellers.to_vec() });
        d[DAY..DAY + 8].copy_from_slice(&day.to_le_bytes());
        d[SPENT..SPENT + 8].copy_from_slice(&spent.to_le_bytes());
        d
    }

    // The frozen v1 layout (vectors/policy-v1-devnet-2026-12-14.*): the devnet policy's real bytes. If an offset
    // moves, this fails; outside readers (Agent OS) lock against the same bytes.
    #[test]
    fn v1_vector_layout() {
        let hex = include_str!("../vectors/policy-v1-devnet-2026-12-14.hex").trim();
        let p: Vec<u8> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
        assert_eq!(p.len(), POLICY_LEN);
        assert_eq!(p[VERSION], 1);
        assert_eq!(key_at(&p, OWNER), pubkey!("2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF"));
        assert_eq!(key_at(&p, ASSET), pubkey!("AH4nTvX8RzJYd4TsPgRReKubcrVraM2zUDUzA2XdCHM1"));
        assert_eq!(key_at(&p, AGENT_KEY), pubkey!("3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj"));
        let mint = pubkey!("GG3iTfvbsSeVjTxYPN8mFdmrDe8HEaQtNM1vB51HUFhc");
        assert_eq!(key_at(&p, MINT), mint);
        assert_eq!(p[SELLER_COUNT], 2);
        let seller = pubkey!("AsE8t6fG17vmS5frLEshNva8Rr5s7prpZZkEtvjg34mv");
        assert_eq!(key_at(&p, SELLERS), seller);
        assert_eq!(key_at(&p, SELLERS + 32), pubkey!("BeN4wtvHDbMvgLpRGrvUUrwmajnXWJjFbAoeCgy9QhJf"));
        assert!(p[SELLERS + 64..].iter().all(|b| *b == 0));
        // 0.02 a payment, 0.10 a day, nothing spent yet (day 0).
        assert_eq!(check_payment(&p, 20_000, &seller, &mint, 20_436), Ok((20_436, 20_000)));
        assert_eq!(check_payment(&p, 20_001, &seller, &mint, 20_436), Err(LimitError::OverPaymentLimit));
    }

    #[test]
    fn limits_hold() {
        let (mint, a, b, other) = (Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique(), Pubkey::new_unique());
        let p = policy(20_000, 100_000, &[a, b], &mint, 100, 0);
        assert_eq!(check_payment(&p, 20_000, &a, &mint, 100), Ok((100, 20_000)));
        assert_eq!(check_payment(&p, 20_001, &a, &mint, 100), Err(LimitError::OverPaymentLimit));
        assert_eq!(check_payment(&p, 0, &a, &mint, 100), Err(LimitError::OverPaymentLimit));
        assert_eq!(check_payment(&p, 10_000, &other, &mint, 100), Err(LimitError::SellerNotAllowed));
        assert_eq!(check_payment(&p, 10_000, &b, &Pubkey::new_unique(), 100), Err(LimitError::WrongMint));
    }

    #[test]
    fn day_limit_and_rollover() {
        let (mint, a) = (Pubkey::new_unique(), Pubkey::new_unique());
        let p = policy(20_000, 100_000, &[a], &mint, 100, 90_000);
        assert_eq!(check_payment(&p, 10_000, &a, &mint, 100), Ok((100, 100_000)));
        assert_eq!(check_payment(&p, 10_001, &a, &mint, 100), Err(LimitError::OverDayLimit));
        // A new UTC day starts from zero.
        assert_eq!(check_payment(&p, 20_000, &a, &mint, 101), Ok((101, 20_000)));
    }

    #[test]
    fn closed_policy_pays_nothing() {
        let (mint, a) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut p = policy(20_000, 100_000, &[a], &mint, 100, 0);
        p[VERSION] = 0;
        assert_eq!(check_payment(&p, 1, &a, &mint, 100), Err(LimitError::PolicyClosed));
    }

    #[test]
    fn parse_limits_rejects_bad_input() {
        let a = Pubkey::new_unique();
        let mut ok = Vec::new();
        ok.extend_from_slice(&20_000u64.to_le_bytes());
        ok.extend_from_slice(&100_000u64.to_le_bytes());
        ok.push(1);
        ok.extend_from_slice(a.as_ref());
        assert_eq!(parse_limits(&ok).unwrap(), Limits { max_per_payment: 20_000, max_per_day: 100_000, sellers: vec![a] });
        assert!(parse_limits(&ok[..ok.len() - 1]).is_err()); // short
        let mut none = ok.clone();
        none[16] = 0;
        assert!(parse_limits(&none[..17]).is_err()); // no sellers
        let mut five = ok.clone();
        five[16] = 5;
        assert!(parse_limits(&five).is_err()); // too many / wrong length
        let mut inverted = ok.clone();
        inverted[8..16].copy_from_slice(&10_000u64.to_le_bytes());
        assert!(parse_limits(&inverted).is_err()); // day < payment
    }

    fn policy_v2(max_payment: u64, max_day: u64, sellers: &[Pubkey], mint: &Pubkey, day: i64, spent: u64) -> Vec<u8> {
        let mut d = vec![0u8; POLICY_V2_LEN];
        d[VERSION] = 2;
        d[MINT..MINT + 32].copy_from_slice(mint.as_ref());
        write_limits_v2(&mut d, &LimitsV2 { max_per_payment: max_payment, max_per_day: max_day, sellers_root: sellers_root(sellers), seller_total: sellers.len() as u32 });
        d[DAY..DAY + 8].copy_from_slice(&day.to_le_bytes());
        d[SPENT..SPENT + 8].copy_from_slice(&spent.to_le_bytes());
        d
    }

    #[test]
    fn v2_every_listed_seller_proves_and_no_one_else() {
        for n in [1usize, 2, 3, 5, 8, 100, 1000] {
            let sellers: Vec<Pubkey> = (0..n).map(|_| Pubkey::new_unique()).collect();
            let root = sellers_root(&sellers);
            for (i, s) in sellers.iter().enumerate() {
                let proof = seller_proof(&sellers, i);
                assert!(proof.len() <= MAX_PROOF);
                assert!(on_root(&root, s, &proof), "seller {i} of {n}");
            }
            let outsider = Pubkey::new_unique();
            assert!(!on_root(&root, &outsider, &seller_proof(&sellers, 0)));
            // Another seller's proof does not work for a seller it wasn't made for (n > 2).
            if n > 2 {
                assert!(!on_root(&root, &sellers[0], &seller_proof(&sellers, n - 1)));
            }
        }
    }

    #[test]
    fn v2_a_node_cannot_pass_as_a_seller() {
        // With four sellers, the inner node over sellers 0 and 1 is 32 bytes like a key; posing it as the destination
        // with seller 2-3's node as proof must fail (leaves and nodes are hashed with different prefixes).
        let sellers: Vec<Pubkey> = (0..4).map(|_| Pubkey::new_unique()).collect();
        let root = sellers_root(&sellers);
        let left = merkle_node(&seller_leaf(&sellers[0]), &seller_leaf(&sellers[1]));
        let right = merkle_node(&seller_leaf(&sellers[2]), &seller_leaf(&sellers[3]));
        assert_eq!(merkle_node(&left, &right), root);
        assert!(!on_root(&root, &Pubkey::new_from_array(left), &[right]));
    }

    #[test]
    fn v2_limits_hold_and_versions_do_not_mix() {
        let mint = Pubkey::new_unique();
        let sellers: Vec<Pubkey> = (0..50).map(|_| Pubkey::new_unique()).collect();
        let p = policy_v2(20_000, 100_000, &sellers, &mint, 100, 90_000);
        let proof = seller_proof(&sellers, 37);
        assert_eq!(check_payment_v2(&p, 10_000, &sellers[37], &mint, 100, &proof), Ok((100, 100_000)));
        assert_eq!(check_payment_v2(&p, 10_001, &sellers[37], &mint, 100, &proof), Err(LimitError::OverDayLimit));
        assert_eq!(check_payment_v2(&p, 20_001, &sellers[37], &mint, 101, &proof), Err(LimitError::OverPaymentLimit));
        assert_eq!(check_payment_v2(&p, 1, &Pubkey::new_unique(), &mint, 100, &proof), Err(LimitError::SellerNotAllowed));
        assert_eq!(check_payment_v2(&p, 1, &sellers[37], &Pubkey::new_unique(), 100, &proof), Err(LimitError::WrongMint));
        assert_eq!(check_payment_v2(&p, 1, &sellers[37], &mint, 100, &vec![[0u8; 32]; MAX_PROOF + 1]), Err(LimitError::SellerNotAllowed));
        // A v1 check never reads a v2 policy, and the other way round.
        assert_eq!(check_payment(&p, 1, &sellers[37], &mint, 100), Err(LimitError::PolicyClosed));
        let v1 = policy(20_000, 100_000, &sellers[..2], &mint, 100, 0);
        assert_eq!(check_payment_v2(&v1, 1, &sellers[0], &mint, 100, &seller_proof(&sellers[..2], 0)), Err(LimitError::PolicyClosed));
    }

    #[test]
    fn parse_limits_v2_rejects_bad_input() {
        let root = sellers_root(&[Pubkey::new_unique()]);
        let mut ok = Vec::new();
        ok.extend_from_slice(&20_000u64.to_le_bytes());
        ok.extend_from_slice(&100_000u64.to_le_bytes());
        ok.extend_from_slice(&root);
        ok.extend_from_slice(&1u32.to_le_bytes());
        assert_eq!(parse_limits_v2(&ok).unwrap().seller_total, 1);
        assert!(parse_limits_v2(&ok[..51]).is_err());
        let mut zero_root = ok.clone();
        zero_root[16..48].fill(0);
        assert!(parse_limits_v2(&zero_root).is_err());
        let mut none = ok.clone();
        none[48..52].copy_from_slice(&0u32.to_le_bytes());
        assert!(parse_limits_v2(&none).is_err());
        let mut too_many = ok.clone();
        too_many[48..52].copy_from_slice(&((1u32 << MAX_PROOF) + 1).to_le_bytes());
        assert!(parse_limits_v2(&too_many).is_err());
        let mut inverted = ok.clone();
        inverted[8..16].copy_from_slice(&10_000u64.to_le_bytes());
        assert!(parse_limits_v2(&inverted).is_err());
    }

    fn list_of(sellers: &[Pubkey], updated: i64) -> Vec<u8> {
        let mut l = vec![0u8; LIST_LEN];
        l[L_TAG] = LIST_TAG;
        let root = sellers_root(sellers);
        write_list_root(&mut l, &root, sellers.len() as u32, 1, updated);
        l
    }

    fn policy_v3(max_payment: u64, max_day: u64, max_age: i64, mint: &Pubkey, day: i64, spent: u64) -> Vec<u8> {
        let mut d = vec![0u8; POLICY_V3_LEN];
        d[VERSION] = 3;
        d[MINT..MINT + 32].copy_from_slice(mint.as_ref());
        write_limits_v3(&mut d, &LimitsV3 { max_per_payment: max_payment, max_per_day: max_day, max_age }, &Pubkey::new_unique());
        d[DAY..DAY + 8].copy_from_slice(&day.to_le_bytes());
        d[SPENT..SPENT + 8].copy_from_slice(&spent.to_le_bytes());
        d
    }

    #[test]
    fn v3_a_dropped_seller_is_refused_and_a_repaired_one_is_paid_again() {
        let mint = Pubkey::new_unique();
        let all: Vec<Pubkey> = (0..20).map(|_| Pubkey::new_unique()).collect();
        let without: Vec<Pubkey> = all.iter().filter(|s| **s != all[7]).copied().collect();
        let now = 1_797_000_000;
        let today = now / 86_400;
        let p = policy_v3(20_000, 100_000, 86_400, &mint, today, 0);
        let proof = seller_proof(&all, 7);
        assert_eq!(check_payment_v3(&p, &list_of(&all, now), 20_000, &all[7], &mint, now, &proof), Ok((today, 20_000)));
        // The next list leaves it out: its old proof, and anyone else's, are worthless; the others keep working.
        let l = list_of(&without, now);
        assert_eq!(check_payment_v3(&p, &l, 1, &all[7], &mint, now, &proof), Err(LimitError::SellerNotAllowed));
        for i in 0..without.len() {
            assert_eq!(check_payment_v3(&p, &l, 1, &all[7], &mint, now, &seller_proof(&without, i)), Err(LimitError::SellerNotAllowed));
            assert_eq!(check_payment_v3(&p, &l, 1, &without[i], &mint, now, &seller_proof(&without, i)), Ok((today, 1)));
        }
        // Repaired: back under the next root, paid again without the owner signing anything.
        assert_eq!(check_payment_v3(&p, &list_of(&all, now + 60), 1, &all[7], &mint, now + 60, &proof), Ok((today, 1)));
    }

    #[test]
    fn v3_a_stale_or_paused_list_pays_nobody_and_the_owners_limits_still_hold() {
        let mint = Pubkey::new_unique();
        let sellers: Vec<Pubkey> = (0..5).map(|_| Pubkey::new_unique()).collect();
        let proof = seller_proof(&sellers, 2);
        let now = 1_797_000_000;
        let today = now / 86_400;
        let p = policy_v3(20_000, 100_000, 86_400, &mint, today, 90_000);
        let pay = |l: &[u8], amount| check_payment_v3(&p, l, amount, &sellers[2], &mint, now, &proof);
        assert_eq!(pay(&list_of(&sellers, now - 86_400), 10_000), Ok((today, 100_000))); // exactly the maximum age
        assert_eq!(pay(&list_of(&sellers, now - 86_401), 10_000), Err(LimitError::ListStale));
        assert_eq!(pay(&list_of(&sellers, now + 5), 10_000), Ok((today, 100_000)));
        assert_eq!(pay(&list_of(&sellers, i64::MIN), 10_000), Err(LimitError::ListStale)); // no overflow
        assert_eq!(pay(&list_of(&sellers, now), 10_001), Err(LimitError::OverDayLimit));
        assert_eq!(pay(&list_of(&sellers, now), 20_001), Err(LimitError::OverPaymentLimit));
        let mut paused = list_of(&sellers, now);
        write_list_root(&mut paused, &[0u8; 32], 0, 2, now);
        assert_eq!(pay(&paused, 1), Err(LimitError::ListPaused));
        assert_eq!(check_payment_v3(&p, &list_of(&sellers, now), 1, &sellers[2], &Pubkey::new_unique(), now, &proof), Err(LimitError::WrongMint));
    }

    #[test]
    fn v3_accounts_do_not_mix() {
        // Every account kind has its own size, so none can stand in for another.
        let sizes = [POLICY_LEN, POLICY_V2_LEN, POLICY_V3_LEN, LIST_LEN];
        for (i, a) in sizes.iter().enumerate() {
            assert!(!sizes[i + 1..].contains(a));
        }
        let mint = Pubkey::new_unique();
        let sellers = [Pubkey::new_unique()];
        let p3 = policy_v3(1, 1, 3_600, &mint, 0, 0);
        assert_eq!(check_payment(&p3, 1, &sellers[0], &mint, 0), Err(LimitError::PolicyClosed));
        assert_eq!(check_payment_v2(&p3, 1, &sellers[0], &mint, 0, &[]), Err(LimitError::PolicyClosed));
        let p2 = policy_v2(1, 1, &sellers, &mint, 0, 0);
        assert_eq!(check_payment_v3(&p2, &list_of(&sellers, 0), 1, &sellers[0], &mint, 0, &[]), Err(LimitError::PolicyClosed));
        assert_eq!(check_payment_v3(&p3, &p2, 1, &sellers[0], &mint, 0, &[]), Err(LimitError::BadAccount));
    }

    #[test]
    fn parse_v3_and_list_reject_bad_input() {
        let limits = |a: u64, b: u64, age: i64| [a.to_le_bytes().to_vec(), b.to_le_bytes().to_vec(), age.to_le_bytes().to_vec()].concat();
        assert!(parse_limits_v3(&limits(1, 2, 86_400)).is_ok());
        assert!(parse_limits_v3(&limits(0, 2, 86_400)).is_err());
        assert!(parse_limits_v3(&limits(3, 2, 86_400)).is_err());
        assert!(parse_limits_v3(&limits(1, 2, MIN_MAX_AGE - 1)).is_err());
        assert!(parse_limits_v3(&limits(1, 2, MAX_MAX_AGE + 1)).is_err());
        assert!(parse_limits_v3(&limits(1, 2, -1)).is_err());
        assert!(parse_limits_v3(&limits(1, 2, 86_400)[..23]).is_err());
        let list = |root: [u8; 32], total: u32| [root.to_vec(), total.to_le_bytes().to_vec()].concat();
        assert_eq!(parse_list_root(&list([7; 32], 5)).unwrap(), ([7; 32], 5));
        assert_eq!(parse_list_root(&list([0; 32], 0)).unwrap(), ([0; 32], 0)); // paused
        assert!(parse_list_root(&list([0; 32], 5)).is_err());
        assert!(parse_list_root(&list([7; 32], 0)).is_err());
        assert!(parse_list_root(&list([7; 32], (1 << MAX_PROOF) + 1)).is_err());
        assert!(parse_list_root(&[0; 35]).is_err());
    }
}

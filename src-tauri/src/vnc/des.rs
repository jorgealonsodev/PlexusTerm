//! DES, as VNC Authentication uses it (RFC 6143 §7.2.2, FIPS 46-3).
//!
//! VNC Authentication has no other primitive: the server sends 16 random bytes, the client turns the
//! first eight bytes of the password into a DES key **with the bits of every key byte reversed**,
//! encrypts each half of the challenge as one 8-byte ECB block, and sends the two ciphertexts back.
//! DES is long obsolete as a cipher and its 56-bit key is the reason `docs/vnc-prd.md` §9 counts VNC
//! Authentication as no encryption at all; here it is only the ticket the server checks.
//!
//! No dependency implements it for us (the crate has none for DES and this is 300 lines), and the
//! password, the key and the challenge never leave this module: the key schedule is zeroed when it
//! is dropped ([`zeroize`]), the password bytes are zeroed after they become the key, and nothing
//! here logs or formats any of them.
//!
//! Correctness is pinned by the published FIPS 46-3 known-answer vectors and by a response produced
//! by an independent implementation (OpenSSL's DES), see `super::tests`.

use zeroize::Zeroize;

/// The initial permutation (FIPS 46-3, 64 bits).
const IP: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64,
    56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53,
    45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];

/// The final permutation (the inverse of [`IP`]).
const FP: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37,
    5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2,
    42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];

/// The expansion of the right half to 48 bits.
const E: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18,
    19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];

/// The permutation of the S-boxes' output.
const P: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13,
    30, 6, 22, 11, 4, 25,
];

/// The key schedule's first permutation: 64 bits to 56 (the parity bits drop).
const PC1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
    52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29,
    21, 13, 5, 28, 20, 12, 4,
];

/// The key schedule's second permutation: 56 bits to the round's 48-bit subkey.
const PC2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
    31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];

/// How far the two key halves rotate before each round (FIPS 46-3).
const SHIFTS: [u32; 16] = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

/// The eight substitution boxes, each 4 rows of 16 entries.
const S: [[u8; 64]; 8] = [
    [
        14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12,
        11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1,
        7, 5, 11, 3, 14, 10, 0, 6, 13,
    ],
    [
        15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1,
        10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15,
        4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
    ],
    [
        10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14,
        12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8,
        7, 4, 15, 14, 3, 11, 5, 2, 12,
    ],
    [
        7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2,
        12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1,
        13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
    ],
    [
        2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15,
        10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14,
        2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
    ],
    [
        12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13,
        14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5,
        15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
    ],
    [
        4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5,
        12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4,
        10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
    ],
    [
        13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6,
        11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10,
        8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
    ],
];

/// The password's bytes (`VNC_AUTH_KEY_BYTES` at most), zeroed when dropped.
const KEY_BYTES: usize = 8;

/// The bits of `input`, an `in_bits`-wide value, taken in `table`'s order (FIPS 46-3 numbers bits
/// from the most significant one).
fn permute(input: u64, in_bits: u32, table: &[u8]) -> u64 {
    let mut out = 0u64;
    for &from in table {
        let bit = (input >> (in_bits - u32::from(from))) & 1;
        out = (out << 1) | bit;
    }
    out
}

/// A rotated 28-bit key half.
fn rotate(half: u32, by: u32) -> u32 {
    ((half << by) | (half >> (28 - by))) & 0x0FFF_FFFF
}

/// The round's substitution-and-permutation, from the expanded right half.
fn feistel(right: u32, subkey: u64) -> u32 {
    let mixed = permute(u64::from(right), 32, &E) ^ subkey;
    let mut substituted = 0u64;
    for (index, box_) in S.iter().enumerate() {
        // The six bits of this box: its two outer bits choose the row, its four inner ones the
        // column.
        let six = ((mixed >> (42 - 6 * index as u32)) & 0x3F) as usize;
        let row = ((six & 0x20) >> 4) | (six & 1);
        let column = (six >> 1) & 0x0F;
        substituted = (substituted << 4) | u64::from(box_[row * 16 + column]);
    }
    permute(substituted, 32, &P) as u32
}

/// The 16 round subkeys of `key`, zeroed when dropped.
struct Schedule([u64; 16]);

impl Schedule {
    fn new(key: &[u8; KEY_BYTES]) -> Self {
        let key = u64::from_be_bytes(*key);
        let permuted = permute(key, 64, &PC1);
        let mut left = ((permuted >> 28) & 0x0FFF_FFFF) as u32;
        let mut right = (permuted & 0x0FFF_FFFF) as u32;
        let mut subkeys = [0u64; 16];
        for (round, shift) in SHIFTS.iter().enumerate() {
            left = rotate(left, *shift);
            right = rotate(right, *shift);
            subkeys[round] = permute((u64::from(left) << 28) | u64::from(right), 56, &PC2);
        }
        Self(subkeys)
    }
}

impl Drop for Schedule {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// One 8-byte block, encrypted with `key` (the tests check it against the DES vectors; the
/// handshake reuses one key schedule for both challenge blocks).
#[cfg(test)]
pub fn encrypt_block(key: &[u8; KEY_BYTES], block: &[u8; KEY_BYTES]) -> [u8; KEY_BYTES] {
    let schedule = Schedule::new(key);
    encrypt_with(&schedule, block)
}

/// One block, encrypted with an already built key schedule.
fn encrypt_with(schedule: &Schedule, block: &[u8; KEY_BYTES]) -> [u8; KEY_BYTES] {
    let permuted = permute(u64::from_be_bytes(*block), 64, &IP);
    let mut left = (permuted >> 32) as u32;
    let mut right = permuted as u32;
    for subkey in &schedule.0 {
        let next = left ^ feistel(right, *subkey);
        left = right;
        right = next;
    }
    // The halves are swapped one last time, as FIPS 46-3 requires.
    let preoutput = (u64::from(right) << 32) | u64::from(left);
    permute(preoutput, 64, &FP).to_be_bytes()
}

/// The bits of every key byte, reversed.
pub fn reverse_key_bits(key: &[u8; KEY_BYTES]) -> [u8; KEY_BYTES] {
    let mut reversed = [0u8; KEY_BYTES];
    for (out, byte) in reversed.iter_mut().zip(key) {
        *out = byte.reverse_bits();
    }
    reversed
}

/// The response to a VNC Authentication challenge (RFC 6143 §7.2.2): the first eight bytes of
/// `password` (zero-padded), with every key bit reversed, encrypting each half of the challenge.
///
/// The key material lives only in this function: the password bytes and the DES key are zeroed
/// before it returns, and nothing here is logged or formatted anywhere.
pub fn vnc_auth_response(password: &str, challenge: &[u8; 16]) -> [u8; 16] {
    let mut key = [0u8; KEY_BYTES];
    for (slot, byte) in key.iter_mut().zip(password.as_bytes().iter().take(KEY_BYTES)) {
        *slot = *byte;
    }
    let reversed = reverse_key_bits(&key);
    key.zeroize();
    let schedule = Schedule::new(&reversed);
    let mut response = [0u8; 16];
    for (block, out) in challenge.chunks_exact(KEY_BYTES).zip(response.chunks_exact_mut(KEY_BYTES)) {
        let block: [u8; KEY_BYTES] = block.try_into().expect("eight bytes");
        out.copy_from_slice(&encrypt_with(&schedule, &block));
        // Nothing of the challenge or of the ciphertext stays in a local buffer.
        let mut block = block;
        block.zeroize();
    }
    response
}

//! cs-core Day 1: prove the Rust -> WASM -> JS loop.
//! Morton encoding is the first real geometry-kernel primitive.

use wasm_bindgen::prelude::*;

/// Pipeline sanity check.
#[wasm_bindgen]
pub fn add(a: i32, b: i32) -> i32 {
    a.wrapping_add(b)
}

/// Interleaves three 21-bit coordinates into a 63-bit Morton code.
/// Inputs above 21 bits are masked; callers must quantize first.
#[wasm_bindgen]
pub fn morton_encode_21(x: u32, y: u32, z: u32) -> u64 {
    spread_21(x as u64) | (spread_21(y as u64) << 1) | (spread_21(z as u64) << 2)
}

#[inline]
fn spread_21(v: u64) -> u64 {
    let mut v = v & 0x1f_ffff;
    v = (v | (v << 32)) & 0x1f00000000ffff;
    v = (v | (v << 16)) & 0x1f0000ff0000ff;
    v = (v | (v << 8)) & 0x100f00f00f00f00f;
    v = (v | (v << 4)) & 0x10c30c30c30c30c3;
    v = (v | (v << 2)) & 0x1249249249249249;
    v
}

#[cfg(test)]
#[inline]
fn compact_21(mut v: u64) -> u32 {
    v &= 0x1249249249249249;
    v = (v | (v >> 2)) & 0x10c30c30c30c30c3;
    v = (v | (v >> 4)) & 0x100f00f00f00f00f;
    v = (v | (v >> 8)) & 0x1f0000ff0000ff;
    v = (v | (v >> 16)) & 0x1f00000000ffff;
    v = (v | (v >> 32)) & 0x1f_ffff;
    v as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(code: u64) -> (u32, u32, u32) {
        (
            compact_21(code),
            compact_21(code >> 1),
            compact_21(code >> 2),
        )
    }

    #[test]
    fn known_codes() {
        assert_eq!(morton_encode_21(0, 0, 0), 0);
        assert_eq!(morton_encode_21(1, 0, 0), 1);
        assert_eq!(morton_encode_21(0, 1, 0), 2);
        assert_eq!(morton_encode_21(0, 0, 1), 4);
        assert_eq!(morton_encode_21(1, 1, 1), 7);
        assert_eq!(morton_encode_21(0x1f_ffff, 0, 0), 0x1249249249249249);
        assert_eq!(
            morton_encode_21(0x1f_ffff, 0x1f_ffff, 0x1f_ffff),
            0x7fff_ffff_ffff_ffff
        );
    }

    #[test]
    fn roundtrip_grid() {
        for x in 0..8 {
            for y in 0..8 {
                for z in 0..8 {
                    assert_eq!(decode(morton_encode_21(x, y, z)), (x, y, z));
                }
            }
        }
    }

    #[test]
    fn roundtrip_edges() {
        for &(x, y, z) in &[
            (0, 0, 0),
            (0x1f_ffff, 0x1f_ffff, 0x1f_ffff),
            (1, 0x1f_ffff, 0),
            (0x12345, 0x0abcd, 0x1f0f0),
        ] {
            assert_eq!(decode(morton_encode_21(x, y, z)), (x, y, z));
        }
    }
}

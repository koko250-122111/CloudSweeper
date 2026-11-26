//! Minimal LAS 1.2/1.4 reader for uncompressed point formats 0-3.

use std::fmt;

const HEADER_SIGNATURE: &[u8; 4] = b"LASF";
const LEGACY_HEADER_SIZE: usize = 227;
const HEADER_SIZE_1_4: usize = 375;

#[derive(Clone, Debug)]
pub struct LasCloud {
    /// Local positions, recentred around `origin` to preserve f32 precision.
    pub positions: Vec<f32>,
    pub classifications: Vec<u8>,
    pub count: usize,
    pub origin: [f64; 3],
    pub bounds_min: [f64; 3],
    pub bounds_max: [f64; 3],
    pub scale: [f64; 3],
    pub offset: [f64; 3],
    pub point_format: u8,
    pub version: [u8; 2],
}

impl LasCloud {
    pub fn len(&self) -> usize {
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// Absolute coordinate of a local point.
    pub fn absolute(&self, index: usize) -> [f64; 3] {
        let base = index * 3;
        [
            self.positions[base] as f64 + self.origin[0],
            self.positions[base + 1] as f64 + self.origin[1],
            self.positions[base + 2] as f64 + self.origin[2],
        ]
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum LasError {
    TooShort { need: usize, got: usize },
    BadSignature,
    UnsupportedVersion(u8, u8),
    Compressed,
    UnsupportedFormat(u8),
    InvalidHeader(&'static str),
    InvalidCount(usize),
    TruncatedPoints { need: usize, got: usize },
}

impl fmt::Display for LasError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooShort { need, got } => {
                write!(f, "file is too short: need {need} bytes, got {got}")
            }
            Self::BadSignature => write!(f, "missing LASF signature"),
            Self::UnsupportedVersion(major, minor) => {
                write!(f, "unsupported LAS version {major}.{minor}")
            }
            Self::Compressed => write!(f, "compressed LAZ payloads are not supported"),
            Self::UnsupportedFormat(format) => {
                write!(f, "unsupported LAS point format {format}")
            }
            Self::InvalidHeader(field) => write!(f, "invalid LAS header field: {field}"),
            Self::InvalidCount(count) => write!(f, "invalid point count {count}"),
            Self::TruncatedPoints { need, got } => {
                write!(
                    f,
                    "point payload is truncated: need {need} bytes, got {got}"
                )
            }
        }
    }
}

impl std::error::Error for LasError {}

pub fn read_las(bytes: &[u8]) -> Result<LasCloud, LasError> {
    if bytes.len() < LEGACY_HEADER_SIZE {
        return Err(LasError::TooShort {
            need: LEGACY_HEADER_SIZE,
            got: bytes.len(),
        });
    }
    if &bytes[0..4] != HEADER_SIGNATURE {
        return Err(LasError::BadSignature);
    }

    let version = [bytes[24], bytes[25]];
    if !(version[0] == 1 && (version[1] == 2 || version[1] == 4)) {
        return Err(LasError::UnsupportedVersion(version[0], version[1]));
    }
    let required_header = if version[1] >= 4 {
        HEADER_SIZE_1_4
    } else {
        LEGACY_HEADER_SIZE
    };
    if bytes.len() < required_header {
        return Err(LasError::TooShort {
            need: required_header,
            got: bytes.len(),
        });
    }

    let header_size = read_u16(bytes, 94) as usize;
    if header_size < required_header {
        return Err(LasError::InvalidHeader("header_size"));
    }
    let point_offset = read_u32(bytes, 96) as usize;
    if point_offset < header_size || point_offset > bytes.len() {
        return Err(LasError::InvalidHeader("offset_to_point_data"));
    }

    let point_format_byte = bytes[104];
    if point_format_byte & 0x80 != 0 {
        return Err(LasError::Compressed);
    }
    let point_format = point_format_byte & 0x3f;
    if point_format > 3 {
        return Err(LasError::UnsupportedFormat(point_format));
    }
    let record_length = read_u16(bytes, 105) as usize;
    let minimum_record = match point_format {
        0 => 20,
        1 => 28,
        2 => 26,
        3 => 34,
        _ => unreachable!(),
    };
    if record_length < minimum_record {
        return Err(LasError::InvalidHeader("point_record_length"));
    }

    let legacy_count = read_u32(bytes, 107) as usize;
    let count = if version[1] >= 4 {
        let extended = read_u64(bytes, 247);
        if extended == 0 {
            legacy_count
        } else {
            usize::try_from(extended).map_err(|_| LasError::InvalidCount(usize::MAX))?
        }
    } else {
        legacy_count
    };
    if count == 0 {
        return Err(LasError::InvalidCount(0));
    }

    let scale = [
        read_f64(bytes, 131),
        read_f64(bytes, 139),
        read_f64(bytes, 147),
    ];
    let offset = [
        read_f64(bytes, 155),
        read_f64(bytes, 163),
        read_f64(bytes, 171),
    ];
    for axis in 0..3 {
        if !scale[axis].is_finite() || scale[axis] == 0.0 {
            return Err(LasError::InvalidHeader("scale"));
        }
        if !offset[axis].is_finite() {
            return Err(LasError::InvalidHeader("offset"));
        }
    }

    let payload = count
        .checked_mul(record_length)
        .ok_or(LasError::InvalidCount(count))?;
    let point_end = point_offset
        .checked_add(payload)
        .ok_or(LasError::InvalidCount(count))?;
    if point_end > bytes.len() {
        return Err(LasError::TruncatedPoints {
            need: point_end,
            got: bytes.len(),
        });
    }

    let header_max = [
        read_f64(bytes, 179),
        read_f64(bytes, 195),
        read_f64(bytes, 211),
    ];
    let header_min = [
        read_f64(bytes, 187),
        read_f64(bytes, 203),
        read_f64(bytes, 219),
    ];
    let origin_source = if header_min
        .iter()
        .chain(header_max.iter())
        .all(|value| value.is_finite())
        && (0..3).all(|axis| header_min[axis] <= header_max[axis])
    {
        header_min
    } else {
        first_point(bytes, point_offset, scale, offset)
    };

    let mut positions = Vec::with_capacity(count * 3);
    let mut classifications = Vec::with_capacity(count);
    let mut bounds_min = [f64::INFINITY; 3];
    let mut bounds_max = [f64::NEG_INFINITY; 3];

    for index in 0..count {
        let base = point_offset + index * record_length;
        let absolute = [
            read_i32(bytes, base) as f64 * scale[0] + offset[0],
            read_i32(bytes, base + 4) as f64 * scale[1] + offset[1],
            read_i32(bytes, base + 8) as f64 * scale[2] + offset[2],
        ];
        for axis in 0..3 {
            bounds_min[axis] = bounds_min[axis].min(absolute[axis]);
            bounds_max[axis] = bounds_max[axis].max(absolute[axis]);
        }
        for axis in 0..3 {
            positions.push((absolute[axis] - origin_source[axis]) as f32);
        }
        classifications.push(bytes[base + 15]);
    }

    if bounds_min.iter().any(|value| !value.is_finite())
        || bounds_max.iter().any(|value| !value.is_finite())
    {
        return Err(LasError::InvalidHeader("bounds"));
    }

    Ok(LasCloud {
        positions,
        classifications,
        count,
        origin: origin_source,
        bounds_min,
        bounds_max,
        scale,
        offset,
        point_format,
        version,
    })
}

fn first_point(bytes: &[u8], point_offset: usize, scale: [f64; 3], offset: [f64; 3]) -> [f64; 3] {
    let base = point_offset;
    [
        read_i32(bytes, base) as f64 * scale[0] + offset[0],
        read_i32(bytes, base + 4) as f64 * scale[1] + offset[1],
        read_i32(bytes, base + 8) as f64 * scale[2] + offset[2],
    ]
}

fn read_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn read_u64(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
    ])
}

fn read_i32(bytes: &[u8], offset: usize) -> i32 {
    i32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn read_f64(bytes: &[u8], offset: usize) -> f64 {
    f64::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_las(points: &[[i32; 3]], classes: &[u8], format: u8) -> Vec<u8> {
        let record_length: usize = match format {
            0 => 20,
            1 => 28,
            2 => 26,
            3 => 34,
            _ => panic!("unsupported test format"),
        };
        let count = points.len();
        let header_size = 227usize;
        let mut buffer = vec![0u8; header_size + count * record_length];
        buffer[0..4].copy_from_slice(HEADER_SIGNATURE);
        buffer[24] = 1;
        buffer[25] = 2;
        buffer[94..96].copy_from_slice(&(header_size as u16).to_le_bytes());
        buffer[96..100].copy_from_slice(&(header_size as u32).to_le_bytes());
        buffer[104] = format;
        buffer[105..107].copy_from_slice(&(record_length as u16).to_le_bytes());
        buffer[107..111].copy_from_slice(&(count as u32).to_le_bytes());
        buffer[131..139].copy_from_slice(&0.01f64.to_le_bytes());
        buffer[139..147].copy_from_slice(&0.01f64.to_le_bytes());
        buffer[147..155].copy_from_slice(&0.01f64.to_le_bytes());
        buffer[155..163].copy_from_slice(&100.0f64.to_le_bytes());
        buffer[163..171].copy_from_slice(&200.0f64.to_le_bytes());
        buffer[171..179].copy_from_slice(&300.0f64.to_le_bytes());

        let xyz: Vec<[f64; 3]> = points
            .iter()
            .map(|point| {
                [
                    point[0] as f64 * 0.01 + 100.0,
                    point[1] as f64 * 0.01 + 200.0,
                    point[2] as f64 * 0.01 + 300.0,
                ]
            })
            .collect();
        let min = xyz.iter().fold([f64::INFINITY; 3], |mut acc, point| {
            for axis in 0..3 {
                acc[axis] = acc[axis].min(point[axis]);
            }
            acc
        });
        let max = xyz.iter().fold([f64::NEG_INFINITY; 3], |mut acc, point| {
            for axis in 0..3 {
                acc[axis] = acc[axis].max(point[axis]);
            }
            acc
        });
        buffer[179..187].copy_from_slice(&max[0].to_le_bytes());
        buffer[187..195].copy_from_slice(&min[0].to_le_bytes());
        buffer[195..203].copy_from_slice(&max[1].to_le_bytes());
        buffer[203..211].copy_from_slice(&min[1].to_le_bytes());
        buffer[211..219].copy_from_slice(&max[2].to_le_bytes());
        buffer[219..227].copy_from_slice(&min[2].to_le_bytes());

        for (index, point) in points.iter().enumerate() {
            let base = header_size + index * record_length;
            buffer[base..base + 4].copy_from_slice(&point[0].to_le_bytes());
            buffer[base + 4..base + 8].copy_from_slice(&point[1].to_le_bytes());
            buffer[base + 8..base + 12].copy_from_slice(&point[2].to_le_bytes());
            buffer[base + 15] = classes[index];
        }
        buffer
    }

    #[test]
    fn reads_points_and_recenters() {
        let points = [[100, 200, 300], [150, 250, 350], [-100, 0, 100]];
        let classes = [3, 7, 18];
        let bytes = synthetic_las(&points, &classes, 3);
        let cloud = read_las(&bytes).unwrap();
        assert_eq!(cloud.count, 3);
        assert_eq!(cloud.classifications, classes);
        assert_eq!(cloud.origin, [99.0, 200.0, 301.0]);
        assert!((cloud.positions[0] - 2.0).abs() < 1.0e-5);
        assert!((cloud.positions[1] - 2.0).abs() < 1.0e-5);
        assert!((cloud.positions[2] - 2.0).abs() < 1.0e-5);
        assert!((cloud.positions[3] - 2.5).abs() < 1.0e-5);
        assert!((cloud.positions[6]).abs() < 1.0e-5);
        let absolute = cloud.absolute(1);
        assert!((absolute[0] - 101.5).abs() < 1.0e-9);
        assert_eq!(cloud.point_format, 3);
        assert_eq!(cloud.version, [1, 2]);
    }

    #[test]
    fn rejects_bad_inputs() {
        assert!(matches!(
            read_las(&[0u8; 10]),
            Err(LasError::TooShort { .. })
        ));
        let mut bytes = synthetic_las(&[[0, 0, 0]], &[0], 0);
        bytes[0] = b'X';
        assert_eq!(read_las(&bytes).unwrap_err(), LasError::BadSignature);

        let mut bytes = synthetic_las(&[[0, 0, 0]], &[0], 0);
        bytes[104] = 6;
        assert_eq!(
            read_las(&bytes).unwrap_err(),
            LasError::UnsupportedFormat(6)
        );

        let mut bytes = synthetic_las(&[[0, 0, 0]], &[0], 0);
        bytes[104] = 0x80;
        assert_eq!(read_las(&bytes).unwrap_err(), LasError::Compressed);

        let mut bytes = synthetic_las(&[[0, 0, 0]], &[0], 0);
        bytes.truncate(bytes.len() - 1);
        assert!(matches!(
            read_las(&bytes),
            Err(LasError::TruncatedPoints { .. })
        ));
    }
}

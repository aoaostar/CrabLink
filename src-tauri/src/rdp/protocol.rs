use bytes::{BufMut as _, Bytes, BytesMut};

pub const VERSION: u8 = 1;
pub const FRAME_HEADER_LEN: usize = 32;
pub const INPUT_LEN: usize = 20;
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_DESKTOP_DIMENSION: u16 = 8192;
const MAGIC: &[u8; 4] = b"CRDP";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameHeader {
    pub desktop_width: u16,
    pub desktop_height: u16,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    pub sequence: u32,
}

pub fn encode_frame(header: FrameHeader, pixels: &[u32]) -> Result<Bytes, &'static str> {
    let expected = usize::from(header.width)
        .checked_mul(usize::from(header.height))
        .ok_or("frame dimensions overflow")?;
    if header.width == 0
        || header.height == 0
        || header.desktop_width == 0
        || header.desktop_height == 0
        || header.desktop_width > MAX_DESKTOP_DIMENSION
        || header.desktop_height > MAX_DESKTOP_DIMENSION
        || header.x >= header.desktop_width
        || header.y >= header.desktop_height
        || u32::from(header.x) + u32::from(header.width) > u32::from(header.desktop_width)
        || u32::from(header.y) + u32::from(header.height) > u32::from(header.desktop_height)
        || pixels.len() != expected
    {
        return Err("invalid frame geometry");
    }
    let payload_len = expected.checked_mul(4).ok_or("frame is too large")?;
    if payload_len > MAX_FRAME_BYTES {
        return Err("frame exceeds the 64 MiB limit");
    }
    let mut output = BytesMut::with_capacity(FRAME_HEADER_LEN + payload_len);
    output.extend_from_slice(MAGIC);
    output.put_u8(VERSION);
    output.put_u8(1);
    output.put_u16_le(0);
    output.put_u16_le(header.desktop_width);
    output.put_u16_le(header.desktop_height);
    output.put_u16_le(header.x);
    output.put_u16_le(header.y);
    output.put_u16_le(header.width);
    output.put_u16_le(header.height);
    output.put_u32_le(header.sequence);
    output.put_u32_le(u32::try_from(payload_len).map_err(|_| "frame is too large")?);
    output.put_u32_le(0);
    for pixel in pixels {
        output.put_u8(((pixel >> 16) & 0xff) as u8);
        output.put_u8(((pixel >> 8) & 0xff) as u8);
        output.put_u8((pixel & 0xff) as u8);
        output.put_u8(0xff);
    }
    Ok(output.freeze())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ClientInput {
    Key {
        code: u8,
        extended: bool,
        pressed: bool,
    },
    MouseMove {
        x: u16,
        y: u16,
    },
    MouseButton {
        button: u8,
        pressed: bool,
    },
    Wheel {
        vertical: bool,
        amount: i16,
    },
    Unicode {
        character: char,
        pressed: bool,
    },
    ReleaseAll,
}

pub fn decode_input(data: &[u8]) -> Result<ClientInput, &'static str> {
    if data.len() != INPUT_LEN || data.first_chunk::<4>() != Some(MAGIC) || data[4] != VERSION {
        return Err("invalid input packet");
    }
    let flags = data[6];
    let button = data[7];
    let x = u16::from_le_bytes([data[8], data[9]]);
    let y = u16::from_le_bytes([data[10], data[11]]);
    let value = u32::from_le_bytes([data[12], data[13], data[14], data[15]]);
    match data[5] {
        1 | 2 => Ok(ClientInput::Key {
            code: u8::try_from(value).map_err(|_| "invalid scancode")?,
            extended: flags & 1 != 0,
            pressed: data[5] == 1,
        }),
        3 => Ok(ClientInput::MouseMove { x, y }),
        4 | 5 if button <= 4 => Ok(ClientInput::MouseButton {
            button,
            pressed: data[5] == 4,
        }),
        6 => Ok(ClientInput::Wheel {
            vertical: flags & 2 != 0,
            amount: i16::try_from(value.cast_signed()).map_err(|_| "invalid wheel delta")?,
        }),
        7 => Ok(ClientInput::ReleaseAll),
        8 | 9 => Ok(ClientInput::Unicode {
            character: char::from_u32(value).ok_or("invalid Unicode scalar")?,
            pressed: data[5] == 8,
        }),
        _ => Err("unknown input packet"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_frames_are_little_endian_rgba() {
        let frame = encode_frame(
            FrameHeader {
                desktop_width: 2,
                desktop_height: 2,
                x: 1,
                y: 1,
                width: 1,
                height: 1,
                sequence: 17,
            },
            &[0x0012_3456],
        )
        .unwrap();
        assert_eq!(u32::from_le_bytes(frame[20..24].try_into().unwrap()), 17);
        assert_eq!(&frame[FRAME_HEADER_LEN..], &[0x12, 0x34, 0x56, 0xff]);
        assert!(
            encode_frame(
                FrameHeader {
                    desktop_width: 2,
                    desktop_height: 2,
                    x: 2,
                    y: 1,
                    width: 1,
                    height: 1,
                    sequence: 0
                },
                &[0],
            )
            .is_err()
        );
    }

    #[test]
    fn desktop_input_is_fixed_size_and_checked() {
        let mut input = vec![0_u8; INPUT_LEN];
        input[..4].copy_from_slice(b"CRDP");
        input[4] = VERSION;
        input[5] = 4;
        input[7] = 2;
        assert_eq!(
            decode_input(&input),
            Ok(ClientInput::MouseButton {
                button: 2,
                pressed: true
            })
        );
        input[7] = 9;
        assert!(decode_input(&input).is_err());
        input[5] = 8;
        input[12..16].copy_from_slice(&0x1f600_u32.to_le_bytes());
        assert_eq!(
            decode_input(&input),
            Ok(ClientInput::Unicode {
                character: '😀',
                pressed: true
            })
        );
    }
}

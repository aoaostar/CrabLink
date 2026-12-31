use std::sync::{Arc, Mutex};

use tokio::sync::watch;

use super::protocol::{FrameHeader, MAX_FRAME_BYTES};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Region {
    left: u16,
    top: u16,
    right: u16,
    bottom: u16,
}

impl Region {
    fn include(self, other: Self) -> Self {
        Self {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }
}

#[derive(Default)]
struct State {
    width: u16,
    height: u16,
    pixels: Vec<u32>,
    dirty: Option<Region>,
    sequence: u32,
    version: u64,
}

/// Keeps one complete framebuffer and coalesces dirty regions while a slow
/// client is busy. No dirty update is discarded and memory stays bounded.
#[derive(Clone)]
pub struct FrameCoalescer {
    state: Arc<Mutex<State>>,
    versions: watch::Sender<u64>,
}

impl FrameCoalescer {
    pub fn new() -> (Self, watch::Receiver<u64>) {
        let (versions, receiver) = watch::channel(0);
        (
            Self {
                state: Arc::new(Mutex::new(State::default())),
                versions,
            },
            receiver,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn push(
        &self,
        pixels: &[u32],
        desktop_width: u16,
        desktop_height: u16,
        left: u16,
        top: u16,
        right: u16,
        bottom: u16,
    ) -> Result<(), &'static str> {
        if desktop_width == 0
            || desktop_height == 0
            || left > right
            || top > bottom
            || right >= desktop_width
            || bottom >= desktop_height
        {
            return Err("invalid RDP update geometry");
        }
        let desktop_len = usize::from(desktop_width)
            .checked_mul(usize::from(desktop_height))
            .ok_or("RDP framebuffer is too large")?;
        if desktop_len
            .checked_mul(4)
            .is_none_or(|bytes| bytes > MAX_FRAME_BYTES)
        {
            return Err("RDP framebuffer exceeds the frame limit");
        }
        let region_width = usize::from(right - left + 1);
        let region_height = usize::from(bottom - top + 1);
        let region_len = region_width
            .checked_mul(region_height)
            .ok_or("RDP dirty region is too large")?;
        if pixels.len() != region_len {
            return Err("RDP dirty region pixel count mismatch");
        }
        let mut state = self
            .state
            .lock()
            .map_err(|_| "RDP framebuffer is unavailable")?;
        if state.width != desktop_width || state.height != desktop_height {
            state.width = desktop_width;
            state.height = desktop_height;
            state.pixels = vec![0; desktop_len];
            state.dirty = None;
        }
        for row in 0..region_height {
            let target = (usize::from(top) + row) * usize::from(desktop_width) + usize::from(left);
            let source = row * region_width;
            state.pixels[target..target + region_width]
                .copy_from_slice(&pixels[source..source + region_width]);
        }
        let update = Region {
            left,
            top,
            right,
            bottom,
        };
        state.dirty = Some(state.dirty.map_or(update, |dirty| dirty.include(update)));
        state.version = state.version.wrapping_add(1);
        let version = state.version;
        drop(state);
        self.versions.send_replace(version);
        Ok(())
    }

    pub fn take(&self) -> Option<(FrameHeader, Vec<u32>)> {
        let mut state = self.state.lock().ok()?;
        let dirty = state.dirty.take()?;
        let width = dirty.right - dirty.left + 1;
        let height = dirty.bottom - dirty.top + 1;
        let row_len = usize::from(width);
        let mut pixels = vec![0; row_len * usize::from(height)];
        for row in 0..usize::from(height) {
            let source =
                (usize::from(dirty.top) + row) * usize::from(state.width) + usize::from(dirty.left);
            let target = row * row_len;
            pixels[target..target + row_len]
                .copy_from_slice(&state.pixels[source..source + row_len]);
        }
        let header = FrameHeader {
            desktop_width: state.width,
            desktop_height: state.height,
            x: dirty.left,
            y: dirty.top,
            width,
            height,
            sequence: state.sequence,
        };
        state.sequence = state.sequence.wrapping_add(1);
        Some((header, pixels))
    }

    /// Returns the complete framebuffer without consuming pending dirty regions.
    /// Used when another window takes over a live session without reconnecting.
    pub fn snapshot_full(&self) -> Option<(FrameHeader, Vec<u32>)> {
        let mut state = self.state.lock().ok()?;
        if state.width == 0 || state.height == 0 || state.pixels.is_empty() {
            return None;
        }
        let header = FrameHeader {
            desktop_width: state.width,
            desktop_height: state.height,
            x: 0,
            y: 0,
            width: state.width,
            height: state.height,
            sequence: state.sequence,
        };
        state.sequence = state.sequence.wrapping_add(1);
        Some((header, state.pixels.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unions_dirty_regions_without_losing_the_latest_pixels() {
        let (frames, _versions) = FrameCoalescer::new();
        frames.push(&[1; 16], 4, 4, 0, 0, 3, 3).unwrap();
        let (initial, initial_pixels) = frames.take().unwrap();
        assert_eq!(
            (initial.x, initial.y, initial.width, initial.height),
            (0, 0, 4, 4)
        );
        assert_eq!(initial_pixels, vec![1; 16]);

        frames.push(&[2], 4, 4, 1, 1, 1, 1).unwrap();
        frames.push(&[3], 4, 4, 2, 2, 2, 2).unwrap();
        let (header, pixels) = frames.take().unwrap();
        assert_eq!(
            (header.x, header.y, header.width, header.height),
            (1, 1, 2, 2)
        );
        assert_eq!(pixels, vec![2, 1, 1, 3]);
        assert!(frames.take().is_none());
    }

    #[test]
    fn pending_initial_frame_keeps_the_complete_dirty_region() {
        let (frames, _versions) = FrameCoalescer::new();
        frames.push(&[1; 16], 4, 4, 0, 0, 3, 3).unwrap();
        frames.push(&[2], 4, 4, 1, 1, 1, 1).unwrap();
        let (header, pixels) = frames.take().unwrap();
        assert_eq!(
            (header.x, header.y, header.width, header.height),
            (0, 0, 4, 4)
        );
        assert_eq!(pixels[5], 2);
        assert_eq!(pixels.iter().filter(|pixel| **pixel == 1).count(), 15);
    }

    #[test]
    fn a_resize_replaces_the_framebuffer_and_requires_a_full_update() {
        let (frames, _versions) = FrameCoalescer::new();
        frames.push(&[1; 16], 4, 4, 0, 0, 3, 3).unwrap();
        let _ = frames.take();
        frames.push(&[7, 8, 9, 10], 2, 2, 0, 0, 1, 1).unwrap();
        let (header, pixels) = frames.take().unwrap();
        assert_eq!((header.desktop_width, header.desktop_height), (2, 2));
        assert_eq!(pixels, vec![7, 8, 9, 10]);
    }

    #[test]
    fn full_snapshot_preserves_pending_dirty_region() {
        let (frames, _versions) = FrameCoalescer::new();
        assert!(frames.snapshot_full().is_none());
        frames.push(&[1; 16], 4, 4, 0, 0, 3, 3).unwrap();
        let _ = frames.take();
        assert!(frames.snapshot_full().is_some());
        frames.push(&[2; 16], 4, 4, 0, 0, 3, 3).unwrap();
        frames.push(&[5], 4, 4, 1, 1, 1, 1).unwrap();
        let (header, pixels) = frames.snapshot_full().unwrap();
        assert_eq!(
            (header.x, header.y, header.width, header.height),
            (0, 0, 4, 4)
        );
        assert_eq!(pixels[5], 5);
        assert_eq!(pixels[0], 2);
        let (_, pending_pixels) = frames.take().unwrap();
        assert_eq!(pending_pixels[5], 5);
    }
}

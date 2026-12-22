use anyhow::{bail, Context, Result};
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SampleFormat, SizedSample,
};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use crate::recording::{encode, RATE};
pub const LIMIT: Duration = Duration::from_secs(300);

pub fn devices() -> Result<Vec<String>> {
    Ok(cpal::default_host()
        .input_devices()?
        .filter_map(|d| d.name().ok())
        .collect())
}

#[derive(Default)]
struct Buffer {
    samples: Vec<i16>,
    error: Option<String>,
}

pub struct Capture {
    stream: cpal::Stream,
    start: Instant,
    buffer: Arc<Mutex<Buffer>>,
}

impl Capture {
    pub fn start(name: &str) -> Result<Self> {
        let host = cpal::default_host();
        let device = if name.is_empty() {
            host.default_input_device()
        } else {
            host.input_devices()?
                .find(|d| d.name().is_ok_and(|s| s == name))
        }
        .context("Microphone unavailable")?;
        let cfg = device.default_input_config()?;
        let buffer = Arc::new(Mutex::new(Buffer::default()));
        let build = match cfg.sample_format() {
            SampleFormat::I16 => build::<i16>,
            SampleFormat::F32 => build::<f32>,
            SampleFormat::I32 => build::<i32>,
            SampleFormat::U16 => build::<u16>,
            other => bail!("Unsupported microphone format: {other}"),
        };
        let stream = build(&device, &cfg.config(), buffer.clone())?;
        stream.play()?;
        Ok(Self {
            stream,
            start: Instant::now(),
            buffer,
        })
    }

    pub fn finish(self) -> Result<Option<Vec<u8>>> {
        let elapsed = self.start.elapsed();
        drop(self.stream);
        if elapsed <= Duration::from_millis(220) {
            return Ok(None);
        }
        let mut b = self.buffer.lock().unwrap();
        if let Some(error) = b.error.take() {
            bail!("{error}")
        }
        encode(&b.samples)
    }
}

fn build<T: SizedSample>(
    device: &cpal::Device,
    cfg: &cpal::StreamConfig,
    buffer: Arc<Mutex<Buffer>>,
) -> Result<cpal::Stream>
where
    f32: FromSample<T>,
{
    let channels = cfg.channels as usize;
    let rate = cfg.sample_rate.0;
    let (mut phase, mut sum, mut count) = (0, 0.0, 0u32);
    let errors = buffer.clone();
    Ok(device.build_input_stream(
        cfg,
        move |data: &[T], _| {
            let mut b = buffer.lock().unwrap();
            for frame in data.chunks_exact(channels) {
                sum += frame.iter().map(|&s| s.to_sample::<f32>()).sum::<f32>() / channels as f32;
                count += 1;
                phase += RATE;
                while phase >= rate {
                    if b.samples.len() >= RATE as usize * 300 {
                        return;
                    }
                    b.samples.push((sum / count as f32 * 32767.) as i16);
                    phase -= rate;
                }
                if phase < RATE {
                    sum = 0.;
                    count = 0
                }
            }
        },
        move |e| errors.lock().unwrap().error = Some(e.to_string()),
        None,
    )?)
}

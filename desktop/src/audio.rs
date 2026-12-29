use anyhow::{bail, Context, Result};
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SampleFormat, SampleRate, SizedSample, SupportedStreamConfig,
    SupportedStreamConfigRange,
};
use std::sync::{Arc, Mutex};

use crate::recording::{check_rate, encode, Quality, OPUS_RATES};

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
    buffer: Arc<Mutex<Buffer>>,
    rate: u32,
}

fn preferred(
    ranges: &[SupportedStreamConfigRange],
) -> impl Iterator<Item = SupportedStreamConfig> + '_ {
    OPUS_RATES.into_iter().filter_map(|rate| {
        ranges
            .iter()
            .filter_map(|range| range.try_with_sample_rate(SampleRate(rate)))
            .filter(|cfg| {
                matches!(
                    cfg.sample_format(),
                    SampleFormat::I16 | SampleFormat::F32 | SampleFormat::I32 | SampleFormat::U16
                )
            })
            .min_by_key(|cfg| (cfg.channels(), cfg.sample_format() != SampleFormat::I16))
    })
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
        // Avoid probing every format on the common 48 kHz path. Some drivers
        // advertise configurations they cannot open. Only try Opus rates.
        let default = device.default_input_config();
        if let Ok(cfg) = &default {
            if cfg.sample_rate().0 == 48000 && cfg.channels() == 1 {
                if let Ok(capture) = Self::open(&device, cfg) {
                    return Ok(capture);
                }
            }
        }
        let ranges = device
            .supported_input_configs()
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        for cfg in preferred(&ranges) {
            if let Ok(capture) = Self::open(&device, &cfg) {
                return Ok(capture);
            }
        }
        let cfg = default?;
        check_rate(cfg.sample_rate().0)?;
        Self::open(&device, &cfg)
    }

    fn open(device: &cpal::Device, cfg: &SupportedStreamConfig) -> Result<Self> {
        let buffer = Arc::new(Mutex::new(Buffer::default()));
        let build = match cfg.sample_format() {
            SampleFormat::I16 => build::<i16>,
            SampleFormat::F32 => build::<f32>,
            SampleFormat::I32 => build::<i32>,
            SampleFormat::U16 => build::<u16>,
            other => bail!("Unsupported microphone format: {other}"),
        };
        let stream = build(device, &cfg.config(), buffer.clone())?;
        stream.play()?;
        Ok(Self {
            stream,
            buffer,
            rate: cfg.sample_rate().0,
        })
    }

    pub fn finish(self, quality: Quality) -> Result<Option<Vec<u8>>> {
        drop(self.stream);
        let b = self.buffer.lock().unwrap();
        let take = encode(&b.samples, self.rate, quality)?;
        // Keep what was recorded before the microphone failed.
        match &b.error {
            Some(error) if take.is_none() => bail!("{error}"),
            _ => Ok(take),
        }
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
    let errors = buffer.clone();
    Ok(device.build_input_stream(
        cfg,
        move |data: &[T], _| {
            let mut b = buffer.lock().unwrap();
            b.samples.extend(data.chunks_exact(channels).map(|frame| {
                let mono =
                    frame.iter().map(|&s| s.to_sample::<f32>()).sum::<f32>() / channels as f32;
                (mono * 32768.) as i16
            }));
        },
        move |e| errors.lock().unwrap().error = Some(e.to_string()),
        None,
    )?)
}

#[test]
fn prefer_opus_rates_then_mono_without_resampling() {
    let config = |channels, min, max| {
        SupportedStreamConfigRange::new(
            channels,
            SampleRate(min),
            SampleRate(max),
            cpal::SupportedBufferSize::Unknown,
            SampleFormat::I16,
        )
    };
    let cd = config(1, 44100, 44100);
    let low = config(1, 8000, 24000);
    let stereo = config(2, 44100, 96000);
    assert!(preferred(&[cd]).next().is_none());
    assert_eq!(
        preferred(&[cd, low, stereo])
            .map(|c| c.sample_rate().0)
            .collect::<Vec<_>>(),
        OPUS_RATES
    );
    assert_eq!(
        preferred(&[stereo, config(1, 48000, 48000)])
            .next()
            .unwrap()
            .channels(),
        1
    );
}

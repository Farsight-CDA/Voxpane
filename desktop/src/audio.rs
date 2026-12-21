use anyhow::{bail, Context, Result};
use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SampleFormat, SizedSample,
};
use std::{
    io::Cursor,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const RATE: u32 = 16000;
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

fn encode(samples: &[i16]) -> Result<Option<Vec<u8>>> {
    let active = samples
        .as_chunks::<320>()
        .0
        .iter()
        .filter(|frame| {
            frame.iter().map(|&v| i64::from(v).pow(2)).sum::<i64>() as f64
                > 10f64.powf(-4.5) * 32768. * 32768. * 320.
        })
        .take(3)
        .count();
    if active < 3 {
        return Ok(None);
    }
    let mut wav = Cursor::new(Vec::new());
    let mut writer = hound::WavWriter::new(
        &mut wav,
        hound::WavSpec {
            channels: 1,
            sample_rate: RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )?;
    for &s in samples {
        writer.write_sample(s)?
    }
    writer.finalize()?;
    Ok(Some(wav.into_inner()))
}

#[test]
fn activity_and_wav() {
    assert!(encode(&[]).unwrap().is_none());
    assert!(encode(&[0; 16000]).unwrap().is_none());
    assert!(encode(&[400; 959]).unwrap().is_none());
    let bytes = encode(&[400; 960]).unwrap().unwrap();
    let reader = hound::WavReader::new(Cursor::new(bytes)).unwrap();
    assert_eq!(reader.duration(), 960);
    assert_eq!(reader.spec().sample_rate, 16000);
}

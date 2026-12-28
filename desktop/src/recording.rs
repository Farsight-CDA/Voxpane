use anyhow::{ensure, Result};
use ogg::{
    PacketWriteEndInfo::{EndPage, EndStream, NormalPacket},
    PacketWriter,
};
use opus::{Application, Bitrate, Channels, Encoder};
use std::io::Cursor;

pub const OPUS_RATES: [u32; 5] = [48000, 24000, 16000, 12000, 8000];

pub enum Audio {
    Ogg(Vec<u8>),
    Wav(Vec<u8>),
}

// Require 200 ms and three complete 20 ms frames above -45 dBFS RMS.
// Keep the entire take, including pauses. The input rate can be a WAV-only rate.
pub fn encode(samples: &[i16], rate: u32) -> Result<Option<Audio>> {
    ensure!(rate >= 50, "Invalid microphone sample rate");
    let frame = rate as usize / 50;
    let threshold = 10f64.powf(-4.5) * 32768. * 32768. * frame as f64;
    if samples.len() * 5 < rate as usize
        || samples
            .chunks_exact(frame)
            .filter(|chunk| {
                chunk.iter().map(|&v| i64::from(v).pow(2)).sum::<i64>() as f64 > threshold
            })
            .nth(2)
            .is_none()
    {
        return Ok(None);
    }
    if OPUS_RATES.contains(&rate) {
        return Ok(Some(Audio::Ogg(ogg_opus(samples, rate)?)));
    }
    let mut wav = Cursor::new(Vec::with_capacity(44 + samples.len() * 2));
    let mut writer = hound::WavWriter::new(
        &mut wav,
        hound::WavSpec {
            channels: 1,
            sample_rate: rate,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )?;
    for &s in samples {
        writer.write_sample(s)?
    }
    writer.finalize()?;
    Ok(Some(Audio::Wav(wav.into_inner())))
}

fn ogg_opus(samples: &[i16], rate: u32) -> Result<Vec<u8>> {
    let mut encoder = Encoder::new(rate, Channels::Mono, Application::Audio)?;
    encoder.set_bitrate(Bitrate::Bits(32_000))?;
    encoder.set_vbr(true)?;
    encoder.set_vbr_constraint(false)?;

    // RFC 7845: pre-skip and granule positions always use a 48 kHz clock.
    let scale = 48000 / rate;
    let delay = encoder.get_lookahead()? as usize;
    let skip = (delay * scale as usize) as u16;
    let mut header = b"OpusHead\x01\x01".to_vec();
    header.extend(skip.to_le_bytes());
    header.extend(rate.to_le_bytes());
    header.extend([0, 0, 0]); // zero gain, channel mapping family 0
    let mut writer = PacketWriter::new(Vec::new());
    let serial = uuid::Uuid::new_v4().as_u128() as u32;
    writer.write_packet(header, serial, EndPage, 0)?;
    writer.write_packet(
        b"OpusTags\x07\0\0\0Voxpane\0\0\0\0".to_vec(),
        serial,
        EndPage,
        0,
    )?;

    // Flush the encoder delay even when the last input frame was full. Trim
    // padding via the final granule position, so neither end loses samples.
    let frame = rate as usize / 50;
    let end = samples.len() + delay;
    let mut padded = vec![0; frame];
    for start in (0..end).step_by(frame) {
        let chunk = match samples.get(start..start + frame) {
            Some(full) => full,
            None => {
                padded.fill(0);
                if let Some(tail) = samples.get(start..) {
                    padded[..tail.len()].copy_from_slice(tail);
                }
                &padded
            }
        };
        let packet = encoder.encode_vec(chunk, 1275)?;
        let next = start + frame;
        let boundary = if next >= end {
            EndStream
        } else if next.is_multiple_of(rate as usize) {
            EndPage
        } else {
            NormalPacket
        };
        writer.write_packet(
            packet,
            serial,
            boundary,
            next.min(end) as u64 * u64::from(scale),
        )?;
    }
    Ok(writer.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_and_wav_fallback() {
        for rate in [8000, 16000, 44100, 48000] {
            let frame = rate as usize / 50;
            let mut take = vec![184; frame * 10];
            assert!(encode(&take, rate).unwrap().is_none());
            for n in [0, 3, 8] {
                take[n * frame..(n + 1) * frame].fill(-185);
            }
            assert!(encode(&take[1..], rate).unwrap().is_none());
            match encode(&take, rate).unwrap().unwrap() {
                Audio::Ogg(_) => assert_ne!(rate, 44100),
                Audio::Wav(bytes) => {
                    assert_eq!(rate, 44100);
                    let reader = hound::WavReader::new(Cursor::new(bytes)).unwrap();
                    assert_eq!(reader.spec().sample_rate, rate);
                    assert_eq!(
                        reader
                            .into_samples::<i16>()
                            .collect::<Result<Vec<_>, _>>()
                            .unwrap(),
                        take
                    );
                }
            }
        }
    }

    #[test]
    fn opus_duration_includes_the_last_sample_at_every_input_rate() -> Result<()> {
        for rate in OPUS_RATES {
            for len in [rate as usize, rate as usize + 1, rate as usize - 1] {
                let samples: Vec<_> = (0..len)
                    .map(|i| if i % 80 < 40 { 3000 } else { -3000 })
                    .collect();
                let Some(Audio::Ogg(bytes)) = encode(&samples, rate)? else {
                    panic!()
                };
                let mut reader = ogg::PacketReader::new(Cursor::new(bytes));
                let header = reader.read_packet_expected()?;
                assert!(header.first_in_stream() && header.last_in_page());
                assert_eq!(&header.data[..10], b"OpusHead\x01\x01");
                let skip = u16::from_le_bytes(header.data[10..12].try_into()?) as u64;
                assert_eq!(&header.data[12..16], &rate.to_le_bytes());
                let tags = reader.read_packet_expected()?;
                assert!(tags.data.starts_with(b"OpusTags") && tags.last_in_page());
                let mut decoder = opus::Decoder::new(48000, Channels::Mono)?;
                let mut pcm = [0; 960];
                let mut decoded = 0;
                let mut audible = false;
                loop {
                    let p = reader.read_packet_expected()?;
                    assert_eq!(decoder.decode(&p.data, &mut pcm, false)?, 960);
                    audible |= pcm.iter().any(|s| s.unsigned_abs() > 100);
                    decoded += 960;
                    if p.last_in_stream() {
                        assert_eq!(p.absgp_page() - skip, len as u64 * u64::from(48000 / rate));
                        assert!(decoded - p.absgp_page() < 960);
                        break;
                    }
                    if p.last_in_page() {
                        assert_eq!(p.absgp_page(), decoded);
                    }
                }
                assert!(audible && reader.read_packet()?.is_none());
            }
        }
        Ok(())
    }
}

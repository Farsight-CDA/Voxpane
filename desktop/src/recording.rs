use anyhow::Result;
use std::io::Cursor;

pub const RATE: u32 = 16000;
const FRAME: usize = RATE as usize / 50;
// Shorter takes are accidental presses.
const SHORTEST: usize = RATE as usize / 5;

// Require three 20 ms frames above -45 dBFS RMS. Keep the entire take, including pauses.
pub fn encode(samples: &[i16]) -> Result<Option<Vec<u8>>> {
    let threshold = 10f64.powf(-4.5) * 32768. * 32768. * FRAME as f64;
    let active = samples
        .as_chunks::<FRAME>()
        .0
        .iter()
        .filter(|frame| frame.iter().map(|&v| i64::from(v).pow(2)).sum::<i64>() as f64 > threshold)
        .take(3)
        .count();
    if active < 3 || samples.len() < SHORTEST {
        return Ok(None);
    }
    let mut wav = Cursor::new(Vec::with_capacity(44 + samples.len() * 2));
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
    assert!(encode(&[184; 16000]).unwrap().is_none());
    assert!(encode(&[400; SHORTEST - 1]).unwrap().is_none());
    let mut take = [0; 3200];
    for n in [0, 3, 8] {
        take[n * FRAME..(n + 1) * FRAME].fill(-185);
    }
    let wav = encode(&take).unwrap().unwrap();
    let reader = hound::WavReader::new(Cursor::new(wav)).unwrap();
    assert_eq!(reader.spec().sample_rate, RATE);
    assert_eq!(
        reader
            .into_samples::<i16>()
            .collect::<Result<Vec<_>, _>>()
            .unwrap(),
        take
    );
}

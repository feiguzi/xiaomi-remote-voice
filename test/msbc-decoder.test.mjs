import test from "node:test";
import assert from "node:assert/strict";

import {
  decodeMsbcFrame,
  decodeMsbcFrames,
  MsbcDecoder,
  MSBC_FRAME_LENGTH,
  MSBC_SAMPLES_PER_FRAME
} from "../src/msbc-decoder.mjs";

function crc8(bytes) {
  let crc = 0x0f;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80 ? ((crc << 1) ^ 0x1d) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

// This frame is generated from deterministic non-audio test bytes. It has the
// mSBC header, valid loudness scale factors, a valid CRC, and synthetic payload.
function buildSyntheticFrame(seed = 0) {
  const frame = Buffer.alloc(MSBC_FRAME_LENGTH);
  frame[0] = 0xad;
  frame[1] = 0x00;
  frame[2] = 0x00;
  frame[4] = 0x33;
  frame[5] = 0x33;
  frame[6] = 0x33;
  frame[7] = 0x33;
  for (let i = 8; i < frame.length; i++) {
    frame[i] = (seed + i * 73) & 0xff;
  }
  frame[3] = crc8([frame[1], frame[2], ...frame.subarray(4, 8)]);
  return frame;
}

function buildSyntheticStream(count = 4) {
  return Buffer.concat(Array.from({ length: count }, (_, index) => buildSyntheticFrame(index)));
}

function readSamplesLE(buffer) {
  const samples = new Int16Array(buffer.length / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = buffer.readInt16LE(i * 2);
  }
  return samples;
}

test("decodeMsbcFrame decodes a synthetic 57-byte frame to 120 samples", () => {
  const samples = decodeMsbcFrame(buildSyntheticFrame());

  assert.ok(samples instanceof Int16Array);
  assert.equal(samples.length, MSBC_SAMPLES_PER_FRAME);
  assert.equal(samples.every((sample) => sample >= -32768 && sample <= 32767), true);
});

test("a standalone synthetic frame matches the first frame of a stream decode", () => {
  const frame = buildSyntheticFrame(3);
  const samples = decodeMsbcFrame(frame);
  const streamPcm = decodeMsbcFrames(Buffer.concat([frame, buildSyntheticFrame(4)]));
  const streamFirstFrame = readSamplesLE(streamPcm.subarray(0, MSBC_SAMPLES_PER_FRAME * 2));
  assert.deepEqual([...samples], [...streamFirstFrame]);
});

test("MsbcDecoder keeps synthesis history across synthetic frames", () => {
  const frames = buildSyntheticStream();
  const decoder = new MsbcDecoder();
  const parts = [];
  for (let offset = 0; offset + MSBC_FRAME_LENGTH <= frames.length; offset += MSBC_FRAME_LENGTH) {
    parts.push(decoder.decodeFrame(frames.subarray(offset, offset + MSBC_FRAME_LENGTH)));
  }
  const streamed = Buffer.concat(parts.map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)));
  const oneShot = decodeMsbcFrames(frames);
  assert.ok(streamed.equals(oneShot), "per-frame streaming decode must equal decodeMsbcFrames");
});

test("decodeMsbcFrames ignores a trailing partial frame", () => {
  const frames = buildSyntheticStream();
  const full = decodeMsbcFrames(frames);

  const withTail = Buffer.concat([frames, Buffer.from([0xad, 0x00, 0x00])]);
  const decoded = decodeMsbcFrames(withTail);
  assert.equal(decoded.length, full.length);
  assert.ok(decoded.equals(full));

  assert.equal(decodeMsbcFrames(Buffer.alloc(0)).length, 0);
  assert.equal(decodeMsbcFrames(Buffer.alloc(MSBC_FRAME_LENGTH - 1)).length, 0);
});

test("rejects frames with a bad syncword", () => {
  const frame = buildSyntheticFrame();
  frame[0] = 0x9c; // standard SBC syncword, not mSBC
  assert.throws(() => decodeMsbcFrame(frame), /syncword/);
  assert.throws(() => decodeMsbcFrames(Buffer.concat([frame])), /frame 0/);
});

test("rejects frames with bad reserved header bytes", () => {
  const frame = buildSyntheticFrame();
  frame[1] = 0x01;
  assert.throws(() => decodeMsbcFrame(frame), /reserved/);
});

test("rejects frames failing the CRC-8 check", () => {
  const corrupted = buildSyntheticFrame();
  // Corrupt a scale factor nibble; the CRC byte is left untouched.
  corrupted[4] ^= 0x10;
  assert.throws(() => decodeMsbcFrame(corrupted), /CRC/);

  // The CRC covers only the header and scale factors, so corrupted payload
  // bits still decode without an error.
  const audioCorrupted = buildSyntheticFrame();
  audioCorrupted[10] ^= 0x01;
  assert.equal(decodeMsbcFrame(audioCorrupted).length, MSBC_SAMPLES_PER_FRAME);
});

test("rejects frames with the wrong length", () => {
  const frame = buildSyntheticFrame();
  assert.throws(() => decodeMsbcFrame(frame.subarray(0, MSBC_FRAME_LENGTH - 1)), /57 bytes/);
  assert.throws(() => decodeMsbcFrame(Buffer.alloc(0)), /57 bytes/);
});

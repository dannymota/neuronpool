export type SoundLength = { seconds: number; most: number };

const LEAST_BYTES_A_SECOND = 750;
const LONGEST_HEADER_SEARCH = 64 * 1024;

const word = (bytes: Uint8Array, at: number, length = 4) => String.fromCharCode(...bytes.subarray(at, at + length));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function wavSeconds(bytes: Uint8Array): number | null {
  if (word(bytes, 0) !== "RIFF" || word(bytes, 8) !== "WAVE") return null;
  const view = viewOf(bytes);
  let perSecond = 0;
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const name = word(bytes, at);
    const size = view.getUint32(at + 4, true);
    if (name === "fmt " && at + 24 <= bytes.byteLength) {
      const coded = view.getUint16(at + 8, true);
      const plain = coded === 1 || coded === 3 || coded === 0xfffe;
      perSecond = plain ? (view.getUint16(at + 10, true) * view.getUint32(at + 12, true) * view.getUint16(at + 22, true)) / 8 : 0;
    }
    if (name === "data") return perSecond > 0 ? Math.min(size, bytes.byteLength - at - 8) / perSecond : null;
    at += 8 + size + (size % 2);
  }
  return null;
}

const MP3_BITRATES = {
  first: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  later: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES = [44_100, 48_000, 32_000];
const MP3_SLOWER: Record<number, number> = { 3: 1, 2: 2, 0: 4 };

function mp3Frame(bytes: Uint8Array, at: number): { size: number; seconds: number } | null {
  if (at + 4 > bytes.byteLength || bytes[at] !== 0xff || (bytes[at + 1]! & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1]! >> 3) & 3;
  const layer = (bytes[at + 1]! >> 1) & 3;
  const slower = MP3_SLOWER[version];
  const rate = MP3_RATES[(bytes[at + 2]! >> 2) & 3];
  if (layer !== 1 || !slower || !rate) return null;
  const first = version === 3;
  const bitrate = (first ? MP3_BITRATES.first : MP3_BITRATES.later)[bytes[at + 2]! >> 4];
  if (!bitrate) return null;
  const samples = first ? 1_152 : 576;
  const padding = (bytes[at + 2]! >> 1) & 1;
  return { size: Math.floor(((samples / 8) * bitrate * 1_000) / (rate / slower)) + padding, seconds: samples / (rate / slower) };
}

function afterTags(bytes: Uint8Array): number {
  if (word(bytes, 0, 3) !== "ID3" || bytes.byteLength < 10) return 0;
  return 10 + [6, 7, 8, 9].reduce((size, at) => size * 128 + (bytes[at]! & 0x7f), 0);
}

function mp3Seconds(bytes: Uint8Array): number | null {
  let at = afterTags(bytes);
  let seconds = 0;
  let frames = 0;
  let lost = 0;
  while (at + 4 <= bytes.byteLength && lost < LONGEST_HEADER_SEARCH) {
    const frame = mp3Frame(bytes, at);
    const next = frame ? at + frame.size : 0;
    if (frame && (next >= bytes.byteLength - 3 || frames > 0 || mp3Frame(bytes, next))) {
      seconds += frame.seconds;
      frames += 1;
      lost = 0;
      at = next;
    } else {
      at += 1;
      lost += 1;
    }
  }
  return frames > 1 ? seconds : null;
}

function flacSeconds(bytes: Uint8Array): number | null {
  const at = afterTags(bytes);
  if (word(bytes, at) !== "fLaC" || at + 26 > bytes.byteLength) return null;
  const packed = viewOf(bytes).getBigUint64(at + 18, false);
  const rate = Number(packed >> 44n);
  const samples = Number(packed & 0xfffffffffn);
  return rate > 0 && samples > 0 ? samples / rate : null;
}

function oggSeconds(bytes: Uint8Array): number | null {
  if (word(bytes, 0) !== "OggS" || bytes.byteLength < 58) return null;
  const view = viewOf(bytes);
  const start = 27 + bytes[26]!;
  if (start + 16 > bytes.byteLength) return null;
  const opus = word(bytes, start, 8) === "OpusHead";
  const vorbis = word(bytes, start + 1, 6) === "vorbis";
  const rate = opus ? 48_000 : vorbis ? view.getUint32(start + 12, true) : 0;
  for (let at = bytes.byteLength - 14; rate > 0 && at >= 0; at -= 1) {
    if (bytes[at] === 0x4f && word(bytes, at) === "OggS") return Math.max(0, Number(view.getBigInt64(at + 6, true))) / rate || null;
  }
  return null;
}

function mp4Seconds(bytes: Uint8Array): number | null {
  if (word(bytes, 4) !== "ftyp") return null;
  const view = viewOf(bytes);
  const inside = (from: number, to: number): number | null => {
    for (let at = from; at + 8 <= to; ) {
      const size = view.getUint32(at, false);
      const name = word(bytes, at + 4);
      if (name === "moov") return inside(at + 8, Math.min(to, at + size));
      if (name === "mvhd" && at + 40 <= to) {
        const long = bytes[at + 8] === 1;
        const scale = view.getUint32(at + (long ? 28 : 20), false);
        const length = long ? Number(view.getBigUint64(at + 32, false)) : view.getUint32(at + 24, false);
        return scale > 0 && length > 0 ? length / scale : null;
      }
      if (size === 1 && at + 16 <= to) at += Number(view.getBigUint64(at + 8, false));
      else if (size >= 8) at += size;
      else return null;
    }
    return null;
  };
  return inside(0, bytes.byteLength);
}

export function soundLength(bytes: Uint8Array): SoundLength {
  const counted = wavSeconds(bytes) ?? (word(bytes, afterTags(bytes)) === "fLaC" ? null : mp3Seconds(bytes));
  if (counted !== null) {
    const seconds = Math.max(1, Math.ceil(counted));
    return { seconds, most: seconds };
  }
  const most = Math.max(1, Math.ceil(bytes.byteLength / LEAST_BYTES_A_SECOND));
  const told = flacSeconds(bytes) ?? oggSeconds(bytes) ?? mp4Seconds(bytes) ?? bytes.byteLength / 16_000;
  return { seconds: Math.max(1, Math.min(most, Math.ceil(told))), most };
}

import { Bits, check } from "./media-header-shared";

export interface VideoSize {
   width: number;
   height: number;
}

/** Strips emulation prevention bytes from an H.264 or HEVC NAL unit. */
function rbsp(nal: Buffer): Buffer {
   const out = Buffer.allocUnsafe(nal.length);
   let length = 0,
      zeros = 0;
   for (const byte of nal) {
      if (zeros >= 2 && byte === 3) {
         zeros = 0;
         continue;
      }
      zeros = byte === 0 ? zeros + 1 : 0;
      out[length++] = byte;
   }
   return out.subarray(0, length);
}

function h264Sps(avcC: Buffer): Buffer {
   check(avcC.length >= 8 && avcC[0] === 1);
   check(((avcC[5] ?? 0) & 0x1f) === 1);
   const length = avcC.readUInt16BE(6);
   check(8 + length <= avcC.length && length > 1 && ((avcC[8] ?? 0) & 0x1f) === 7);
   return rbsp(avcC.subarray(9, 8 + length));
}

const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** The size the H.264 decoder reports: the cropped SPS size, or the container size when h264dec accepts it as container cropping. */
export function h264Size(avcC: Buffer, container: VideoSize): VideoSize {
   const bits = new Bits(h264Sps(avcC));
   const profile = bits.read(8);
   bits.skip(16);
   bits.unsigned();
   let chroma = 1,
      separatePlanes = false;
   if (highProfiles.has(profile)) {
      chroma = bits.unsigned();
      check(chroma <= 3);
      if (chroma === 3) separatePlanes = bits.flag();
      bits.unsigned();
      bits.unsigned();
      bits.skip(1);
      if (bits.flag()) {
         for (let list = 0; list < (chroma === 3 ? 12 : 8); list++) {
            if (!bits.flag()) continue;
            let last = 8,
               next = 8;
            for (let index = 0; index < (list < 6 ? 16 : 64) && next; index++) {
               next = (last + bits.signed() + 256) % 256;
               if (next) last = next;
            }
         }
      }
   }
   bits.unsigned();
   const pocType = bits.unsigned();
   if (pocType === 0) bits.unsigned();
   else if (pocType === 1) {
      bits.skip(1);
      bits.signed();
      bits.signed();
      const cycle = bits.unsigned();
      check(cycle < 256);
      for (let index = 0; index < cycle; index++) bits.signed();
   } else check(pocType === 2);
   bits.unsigned();
   bits.skip(1);
   const width = (bits.unsigned() + 1) * 16;
   const mapHeight = bits.unsigned() + 1;
   const frameMbsOnly = bits.flag();
   if (!frameMbsOnly) bits.skip(1);
   bits.skip(1);
   const height = mapHeight * 16 * (frameMbsOnly ? 1 : 2);
   let crop = { left: 0, right: 0, top: 0, bottom: 0 };
   if (bits.flag()) crop = { left: bits.unsigned(), right: bits.unsigned(), top: bits.unsigned(), bottom: bits.unsigned() };
   // h264_ps.c shifts unaligned left crops and rejects invalid ones; leave both to ffprobe.
   check(crop.left === 0 && crop.top === 0);
   const stepX = !separatePlanes && (chroma === 1 || chroma === 2) ? 2 : 1;
   const stepY = (frameMbsOnly ? 1 : 2) * (!separatePlanes && chroma === 1 ? 2 : 1);
   const size = { width: width - crop.right * stepX, height: height - crop.bottom * stepY };
   check(size.width > 0 && size.height > 0);
   const aligned = (value: number) => Math.ceil(value / 16) * 16;
   if (
      container.width > 0 &&
      container.height > 0 &&
      aligned(container.width) === aligned(size.width) &&
      aligned(container.height) === aligned(size.height) &&
      container.width <= size.width &&
      container.height <= size.height
   )
      return container;
   return size;
}

function hevcSps(hvcC: Buffer): Buffer {
   check(hvcC.length >= 23 && hvcC[0] === 1);
   let offset = 23,
      found: Buffer | undefined;
   for (let array = 0; array < (hvcC[22] ?? 0); array++) {
      check(offset + 3 <= hvcC.length);
      const type = hvcC[offset]! & 0x3f,
         count = hvcC.readUInt16BE(offset + 1);
      offset += 3;
      for (let index = 0; index < count; index++) {
         check(offset + 2 <= hvcC.length);
         const length = hvcC.readUInt16BE(offset);
         check(offset + 2 + length <= hvcC.length);
         if (type === 33) {
            check(found === undefined && length > 2);
            found = hvcC.subarray(offset + 4, offset + 2 + length);
         }
         offset += 2 + length;
      }
   }
   check(found !== undefined);
   return rbsp(found);
}

/** The SPS size after the conformance window, which hevcdec reports. */
export function hevcSize(hvcC: Buffer): VideoSize {
   const bits = new Bits(hevcSps(hvcC));
   bits.skip(4);
   const subLayers = bits.read(3);
   bits.skip(1);
   bits.skip(96);
   const present: Array<[boolean, boolean]> = [];
   for (let layer = 0; layer < subLayers; layer++) present.push([bits.flag(), bits.flag()]);
   if (subLayers > 0) bits.skip(2 * (8 - subLayers));
   for (const [profile, level] of present) {
      if (profile) bits.skip(88);
      if (level) bits.skip(8);
   }
   bits.unsigned();
   const chroma = bits.unsigned();
   check(chroma <= 3);
   const separatePlanes = chroma === 3 && bits.flag();
   const width = bits.unsigned(),
      height = bits.unsigned();
   let crop = { left: 0, right: 0, top: 0, bottom: 0 };
   if (bits.flag()) crop = { left: bits.unsigned(), right: bits.unsigned(), top: bits.unsigned(), bottom: bits.unsigned() };
   check(crop.left === 0 && crop.top === 0);
   const stepX = !separatePlanes && (chroma === 1 || chroma === 2) ? 2 : 1;
   const stepY = !separatePlanes && chroma === 1 ? 2 : 1;
   const size = { width: width - crop.right * stepX, height: height - crop.bottom * stepY };
   check(size.width > 0 && size.height > 0);
   return size;
}

/** The largest frame size from the AV1 sequence header in av1C. */
export function av1Size(av1C: Buffer): VideoSize {
   check(av1C.length > 4 && ((av1C[0] ?? 0) & 0x7f) === 1);
   let offset = 4;
   while (offset < av1C.length) {
      const header = av1C[offset]!;
      const type = (header >> 3) & 0x0f,
         extension = (header >> 2) & 1,
         sized = (header >> 1) & 1;
      offset += 1 + extension;
      let length = av1C.length - offset;
      if (sized) {
         length = 0;
         for (let index = 0; ; index++) {
            check(index < 8);
            const byte = av1C[offset++];
            check(byte !== undefined);
            length += (byte & 0x7f) * 2 ** (7 * index);
            if (!(byte & 0x80)) break;
         }
      }
      check(offset + length <= av1C.length);
      if (type === 1) return av1SequenceSize(av1C.subarray(offset, offset + length));
      offset += length;
   }
   return check(false) as never;
}

function av1SequenceSize(data: Buffer): VideoSize {
   const bits = new Bits(data);
   bits.skip(4);
   if (bits.flag()) bits.skip(5);
   else {
      let decoderModel = false,
         delayLength = 0;
      if (bits.flag()) {
         bits.skip(64);
         if (bits.flag()) {
            let zeros = 0;
            while (!bits.read(1)) check(++zeros < 32);
            bits.skip(zeros);
         }
         decoderModel = bits.flag();
         if (decoderModel) {
            delayLength = bits.read(5) + 1;
            bits.skip(42);
         }
      }
      const displayDelay = bits.flag();
      const points = bits.read(5) + 1;
      for (let point = 0; point < points; point++) {
         bits.skip(12);
         if (bits.read(5) > 7) bits.skip(1);
         if (decoderModel && bits.flag()) bits.skip(2 * delayLength + 1);
         if (displayDelay && bits.flag()) bits.skip(4);
      }
   }
   const widthBits = bits.read(4) + 1,
      heightBits = bits.read(4) + 1;
   return { width: bits.read(widthBits) + 1, height: bits.read(heightBits) + 1 };
}

/** The video size ffprobe reports once the decoder has read the codec configuration. */
export function codedSize(codec: string, config: Buffer, container: VideoSize): VideoSize {
   if (codec === "h264" || codec === "hevc") {
      const size = codec === "h264" ? h264Size(config, container) : hevcSize(config);
      // Encoders crop at most one coding block, so a bigger disagreement means a damaged configuration ffmpeg may not trust.
      check(Math.abs(size.width - container.width) < 64 && Math.abs(size.height - container.height) < 64);
      return size;
   }
   check(codec === "av1");
   const size = av1Size(config);
   // Frame headers may override the sequence size, so only a matching container size is trusted.
   check(size.width === container.width && size.height === container.height);
   return size;
}

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseElfVersions, readElfVersions } from "./linux-libraries";

/** A minimal ELF64 shared object with only the sections the version reader looks at. */
function elfObject(options: { machine?: number; soname?: string; defines?: string[]; needs?: Record<string, string[]>; elfClass?: number }): Buffer {
   const strings = ["", options.soname ?? "libexample.so.1", ...(options.defines ?? []), ...Object.entries(options.needs ?? {}).flat(2)];
   const offsets = new Map<string, number>();
   const table: Buffer[] = [];
   let length = 0;
   for (const text of strings) {
      if (offsets.has(text)) continue;
      offsets.set(text, length);
      table.push(Buffer.from(`${text}\0`, "latin1"));
      length += text.length + 1;
   }
   const dynstr = Buffer.concat(table);
   const definitions = [{ name: options.soname ?? "libexample.so.1", base: true }, ...(options.defines ?? []).map((name) => ({ name, base: false }))];
   const verdef = Buffer.alloc(definitions.length * 28);
   definitions.forEach((definition, index) => {
      const at = index * 28;
      verdef.writeUInt16LE(1, at);
      verdef.writeUInt16LE(definition.base ? 1 : 0, at + 2);
      verdef.writeUInt16LE(index + 1, at + 4);
      verdef.writeUInt16LE(1, at + 6);
      verdef.writeUInt32LE(20, at + 12);
      verdef.writeUInt32LE(index === definitions.length - 1 ? 0 : 28, at + 16);
      verdef.writeUInt32LE(offsets.get(definition.name)!, at + 20);
   });
   const files = Object.entries(options.needs ?? {});
   const verneed = Buffer.alloc(files.reduce((total, [, tags]) => total + 16 + tags.length * 16, 0));
   let at = 0;
   files.forEach(([file, tags], index) => {
      verneed.writeUInt16LE(1, at);
      verneed.writeUInt16LE(tags.length, at + 2);
      verneed.writeUInt32LE(offsets.get(file)!, at + 4);
      verneed.writeUInt32LE(16, at + 8);
      verneed.writeUInt32LE(index === files.length - 1 ? 0 : 16 + tags.length * 16, at + 12);
      tags.forEach((tag, item) => {
         const aux = at + 16 + item * 16;
         verneed.writeUInt32LE(offsets.get(tag)!, aux + 8);
         verneed.writeUInt32LE(item === tags.length - 1 ? 0 : 16, aux + 12);
      });
      at += 16 + tags.length * 16;
   });
   const dynstrOffset = 64;
   const verdefOffset = dynstrOffset + dynstr.length;
   const verneedOffset = verdefOffset + verdef.length;
   const sectionOffset = verneedOffset + verneed.length;
   const header = Buffer.alloc(64);
   header.writeUInt32BE(0x7f454c46, 0);
   header[4] = options.elfClass ?? 2;
   header[5] = 1;
   header[6] = 1;
   header.writeUInt16LE(3, 0x10);
   header.writeUInt16LE(options.machine ?? 62, 0x12);
   header.writeBigUInt64LE(BigInt(sectionOffset), 0x28);
   header.writeUInt16LE(64, 0x3a);
   header.writeUInt16LE(4, 0x3c);
   const sections = Buffer.alloc(4 * 64);
   const section = (index: number, type: number, offset: number, size: number, link: number, info: number) => {
      sections.writeUInt32LE(type, index * 64 + 4);
      sections.writeBigUInt64LE(BigInt(offset), index * 64 + 24);
      sections.writeBigUInt64LE(BigInt(size), index * 64 + 32);
      sections.writeUInt32LE(link, index * 64 + 40);
      sections.writeUInt32LE(info, index * 64 + 44);
   };
   section(1, 3, dynstrOffset, dynstr.length, 0, 0);
   section(2, 0x6ffffffd, verdefOffset, verdef.length, 1, definitions.length);
   section(3, 0x6ffffffe, verneedOffset, verneed.length, 1, files.length);
   return Buffer.concat([header, dynstr, verdef, verneed, sections]);
}

const reader = (buffer: Buffer) => (offset: number, length: number) => buffer.subarray(offset, offset + length);

describe("ELF symbol versions", () => {
   it("reads the versions a library defines without its soname entry, and the versions it needs by dependency", () => {
      const object = elfObject({
         soname: "libstdc++.so.6",
         defines: ["GLIBCXX_3.4", "GLIBCXX_3.4.32", "CXXABI_1.3.15"],
         needs: { "libgcc_s.so.1": ["GCC_3.0", "GCC_4.2.0"], "libc.so.6": ["GLIBC_2.34"] },
      });
      expect(parseElfVersions(reader(object))).toEqual({
         machine: 62,
         defines: ["GLIBCXX_3.4", "GLIBCXX_3.4.32", "CXXABI_1.3.15"],
         needs: { "libgcc_s.so.1": ["GCC_3.0", "GCC_4.2.0"], "libc.so.6": ["GLIBC_2.34"] },
      });
   });

   it("reads an unversioned library as defining nothing", () => {
      expect(parseElfVersions(reader(elfObject({ machine: 183 })))).toEqual({ machine: 183, defines: [], needs: {} });
   });

   it("rejects files that are not 64-bit little-endian ELF objects", () => {
      expect(parseElfVersions(reader(Buffer.from("#!/bin/sh\necho not a library\n".padEnd(80))))).toBeUndefined();
      expect(parseElfVersions(reader(elfObject({ elfClass: 1 })))).toBeUndefined();
      expect(parseElfVersions(reader(elfObject({ defines: ["V_1"] }).subarray(0, 100)))).toBeUndefined();
   });

   it("reads a file from disk, and treats an absent file as no library", () => {
      const directory = mkdtempSync(path.join(tmpdir(), "acroclip-elf-"));
      try {
         const file = path.join(directory, "libva.so.2");
         writeFileSync(file, elfObject({ soname: "libva.so.2", defines: ["VA_API_0.32.0", "VA_API_0.33.0"] }));
         expect(readElfVersions(file)?.defines).toEqual(["VA_API_0.32.0", "VA_API_0.33.0"]);
         expect(readElfVersions(path.join(directory, "missing.so"))).toBeUndefined();
      } finally {
         rmSync(directory, { recursive: true, force: true });
      }
   });
});

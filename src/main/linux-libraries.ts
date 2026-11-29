import { closeSync, openSync, readSync } from "node:fs";

/** The symbol versions one ELF object defines and the ones it requires from each dependency. */
export interface ElfVersions {
   /** ELF e_machine, such as 62 for x86_64 or 183 for aarch64. */
   readonly machine: number;
   /** Version tags this object defines, without its base (soname) entry. */
   readonly defines: readonly string[];
   /** Version tags this object requires, by the dependency soname that must define them. */
   readonly needs: Readonly<Record<string, readonly string[]>>;
}

export const runtimeLibraryManifest = "runtime-libraries.json";

/** One library the recorder ships, as scripts/build-native-linux.ts records it in runtime-libraries.json. */
export interface RuntimeLibrary {
   readonly soname: string;
   /** "host" libraries load from the host when it has a compatible copy. "bundled" ones always load from ours. */
   readonly class: "host" | "bundled";
   /** Directory, relative to the recorder root, that holds our copy. */
   readonly directory: string;
   /** Version tags our copy defines. */
   readonly defines: readonly string[];
   /** Version tags the shipped binaries need from this soname, whichever copy loads. */
   readonly needs: readonly string[];
}

export interface RuntimeLibraryManifest {
   readonly version: 1;
   /** ELF e_machine of the shipped binaries. */
   readonly machine: number;
   /** The newest GLIBC_ version tag any shipped binary needs. glibc always comes from the host. */
   readonly glibc?: string | undefined;
   readonly libraries: readonly RuntimeLibrary[];
}

/** Compares dotted version numbers, like glibc's 2.38 and 2.4. */
export function compareVersions(left: string, right: string): number {
   const a = left.split(".").map(Number);
   const b = right.split(".").map(Number);
   for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (a[index] ?? 0) - (b[index] ?? 0);
      if (difference) return difference;
   }
   return 0;
}

/** The newest glibc a set of version tags asks for, or undefined when none is a GLIBC_ tag. */
export function newestGlibc(tags: Iterable<string>): string | undefined {
   let newest: string | undefined;
   for (const tag of tags) {
      const match = /^GLIBC_(\d+(?:\.\d+)+)$/.exec(tag);
      if (match && (!newest || compareVersions(match[1]!, newest) > 0)) newest = match[1]!;
   }
   return newest;
}

export type ElfReader = (offset: number, length: number) => Buffer;

const verdef = 0x6ffffffd;
const verneed = 0x6ffffffe;
const baseVersion = 1;

/**
 * Reads GNU symbol versioning from a 64-bit little-endian ELF object, the only
 * kind the Linux recorder ships. Returns undefined for any other file.
 * The dynamic loader refuses a library that lacks a required version tag, so
 * these tags decide whether a host library can stand in for a bundled one.
 */
export function parseElfVersions(read: ElfReader): ElfVersions | undefined {
   const header = read(0, 64);
   if (header.length < 64 || header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1) return undefined;
   const machine = header.readUInt16LE(0x12);
   const sectionOffset = Number(header.readBigUInt64LE(0x28));
   const sectionSize = header.readUInt16LE(0x3a);
   const sectionCount = header.readUInt16LE(0x3c);
   if (!sectionOffset || sectionSize < 64 || !sectionCount) return { machine, defines: [], needs: {} };
   const table = read(sectionOffset, sectionSize * sectionCount);
   if (table.length < sectionSize * sectionCount) return undefined;
   const section = (index: number) => {
      const base = index * sectionSize;
      return {
         type: table.readUInt32LE(base + 4),
         offset: Number(table.readBigUInt64LE(base + 24)),
         size: Number(table.readBigUInt64LE(base + 32)),
         link: table.readUInt32LE(base + 40),
         info: table.readUInt32LE(base + 44),
      };
   };
   const strings = new Map<number, Buffer>();
   const text = (index: number, offset: number) => {
      let data = strings.get(index);
      if (!data) {
         const owner = section(index);
         data = read(owner.offset, owner.size);
         strings.set(index, data);
      }
      const end = data.indexOf(0, offset);
      if (offset >= data.length || end < 0) throw new Error("ELF version string is out of range");
      return data.toString("latin1", offset, end);
   };
   const defines: string[] = [];
   const needs: Record<string, string[]> = {};
   for (let index = 0; index < sectionCount; index++) {
      const entry = section(index);
      if (entry.type !== verdef && entry.type !== verneed) continue;
      if (entry.link >= sectionCount) return undefined;
      const data = read(entry.offset, entry.size);
      let at = 0;
      for (let count = 0; count < entry.info && at + 16 <= data.length; count++) {
         if (entry.type === verdef) {
            const flags = data.readUInt16LE(at + 2);
            const aux = data.readUInt32LE(at + 12);
            if (!(flags & baseVersion) && at + aux + 8 <= data.length) defines.push(text(entry.link, data.readUInt32LE(at + aux)));
            const next = data.readUInt32LE(at + 16);
            if (!next) break;
            at += next;
         } else {
            const auxCount = data.readUInt16LE(at + 2);
            const file = text(entry.link, data.readUInt32LE(at + 4));
            const tags = (needs[file] ??= []);
            let aux = at + data.readUInt32LE(at + 8);
            for (let item = 0; item < auxCount && aux + 16 <= data.length; item++) {
               tags.push(text(entry.link, data.readUInt32LE(aux + 8)));
               const next = data.readUInt32LE(aux + 12);
               if (!next) break;
               aux += next;
            }
            const next = data.readUInt32LE(at + 12);
            if (!next) break;
            at += next;
         }
      }
   }
   return { machine, defines, needs };
}

/** Reads only the ELF header, section table and version sections, never the whole library. */
export function readElfVersions(file: string): ElfVersions | undefined {
   let descriptor: number;
   try {
      descriptor = openSync(file, "r");
   } catch {
      return undefined;
   }
   try {
      return parseElfVersions((offset, length) => {
         const buffer = Buffer.alloc(length);
         const bytes = readSync(descriptor, buffer, 0, length, offset);
         return buffer.subarray(0, bytes);
      });
   } catch {
      return undefined;
   } finally {
      closeSync(descriptor);
   }
}

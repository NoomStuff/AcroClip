const windowsKeys: Record<string, number> = {
   backspace: 0x08,
   tab: 0x09,
   enter: 0x0d,
   return: 0x0d,
   capslock: 0x14,
   escape: 0x1b,
   esc: 0x1b,
   space: 0x20,
   pageup: 0x21,
   pagedown: 0x22,
   end: 0x23,
   home: 0x24,
   left: 0x25,
   up: 0x26,
   right: 0x27,
   down: 0x28,
   printscreen: 0x2c,
   insert: 0x2d,
   delete: 0x2e,
   nummult: 0x6a,
   numadd: 0x6b,
   numsub: 0x6d,
   numdec: 0x6e,
   numdiv: 0x6f,
   numlock: 0x90,
   scrolllock: 0x91,
   volumemute: 0xad,
   volumedown: 0xae,
   volumeup: 0xaf,
   medianexttrack: 0xb0,
   mediaprevioustrack: 0xb1,
   mediastop: 0xb2,
   mediaplaypause: 0xb3,
   ";": 0xba,
   "=": 0xbb,
   plus: 0xbb,
   ",": 0xbc,
   "-": 0xbd,
   ".": 0xbe,
   "/": 0xbf,
   "`": 0xc0,
   "[": 0xdb,
   "\\": 0xdc,
   "]": 0xdd,
   "'": 0xde,
};

/** The Windows virtual key of an accelerator, without its modifiers. */
export function windowsKey(accelerator: string): number | undefined {
   const key = accelerator.split("+").at(-1)?.toLowerCase() ?? "";
   if (/^[a-z0-9]$/.test(key)) return key.toUpperCase().charCodeAt(0);
   const [, digit] = /^num(\d)$/.exec(key) ?? [];
   if (digit) return 0x60 + Number(digit);
   const [, number] = /^f([1-9]|1\d|2[0-4])$/.exec(key) ?? [];
   if (number) return 0x6f + Number(number);
   return windowsKeys[key];
}

export interface WindowsHotkey {
   key: number;
   modifiers: number;
}

const windowsModifiers: Record<string, number> = {
   alt: 1,
   option: 1,
   control: 2,
   ctrl: 2,
   commandorcontrol: 2,
   cmdorctrl: 2,
   shift: 4,
   command: 8,
   cmd: 8,
   super: 8,
   meta: 8,
};

/** An accelerator the way Windows names it. */
export function windowsHotkey(accelerator: string): WindowsHotkey | undefined {
   const key = windowsKey(accelerator);
   if (key === undefined) return undefined;
   const held = accelerator.toLowerCase().split("+").slice(0, -1);
   return { key, modifiers: held.reduce((bits, name) => bits | (windowsModifiers[name] ?? 0), 0) };
}

/** Longer than the slowest repeat delay Windows offers. A key that's never reported as let go works again after this. */
const heldMs = 1100;
/** Longer than the time between two repeats, and shorter than anyone presses twice. */
const repeatMs = 120;

/** Systems run a global shortcut again and again while its key is held. This tells those repeats from real presses. */
export class HeldKeys {
   private readonly keys = new Map<string, { at: number; held: boolean }>();
   private readonly released: (accelerator: string) => Promise<void> | undefined;

   /** `released` settles once the key of a shortcut is let go. Without an answer, only quick repeats are recognized. */
   constructor(released: (accelerator: string) => Promise<void> | undefined) {
      this.released = released;
   }

   /** Whether the shortcut that just ran is a new press. */
   pressed(accelerator: string): boolean {
      const now = performance.now();
      const last = this.keys.get(accelerator);
      if (last && now - last.at < (last.held ? heldMs : repeatMs)) {
         last.at = now;
         return false;
      }
      const press = { at: now, held: false };
      this.keys.set(accelerator, press);
      const release = this.released(accelerator);
      if (release) {
         press.held = true;
         void release.then(() => (press.held = false));
      }
      return true;
   }
}

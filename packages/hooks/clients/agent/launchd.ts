// UNTESTED and DISABLED: no Mac was available. inherited.ts calls this only when LAUNCHD_ACTIVATION_ENABLED is true (it is false).
// macOS only (loaded by inherited.ts on darwin): the sockets launchd opened for the plist's `Sockets` keys. UNTESTED: it cannot run on
// the Linux hosts this was written on. launch_activate_socket(name, &fds, &count) fills an malloc'ed int array that the caller frees.
import type { Pointer } from "bun:ffi";

const LIBSYSTEM = "/usr/lib/libSystem.B.dylib";
const INT_BYTES = 4;
const MAX_FDS = 16;

// bun:ffi is imported inside the function: a bundle for another runtime then does not load it at start.
export async function activateSocket(name: string): Promise<number[]> {
  const { dlopen, FFIType, read } = await import("bun:ffi");
  const lib = dlopen(LIBSYSTEM, {
    launch_activate_socket: { args: [FFIType.cstring, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    free: { args: [FFIType.ptr], returns: FFIType.void },
  });
  const array = new BigUint64Array(1);
  const count = new BigUint64Array(1);
  if (lib.symbols.launch_activate_socket(Buffer.from(`${name}\0`), array, count) !== 0 || count[0] === 0n) return [];
  const base = Number(array[0]) as Pointer;
  const fds = Array.from({ length: Math.min(Number(count[0]), MAX_FDS) }, (_, i) => read.i32(base, i * INT_BYTES));
  lib.symbols.free(base);
  return fds;
}

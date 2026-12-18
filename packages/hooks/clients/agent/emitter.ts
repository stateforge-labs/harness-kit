// Typing shim: with the two copies of @types/node in this repository, ChildProcess and Server lose `on` and `once` (the shim does the same in headers.ts).
export type Emitter = {
  on(event: string, listener: (...args: never[]) => void): unknown;
  once(event: string, listener: (...args: never[]) => void): unknown;
};

export const emitter = (target: unknown): Emitter => target as Emitter;

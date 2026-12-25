import { PIECE_CHARS } from "./constants.ts";

export interface Piece {
  readonly piece: string;
  readonly more: boolean;
}

/** Cuts a text of any length into pieces that each fit a line. */
export function piecesOf(text: string, size: number = PIECE_CHARS): readonly Piece[] {
  const count = Math.max(1, Math.ceil(text.length / size));
  return Array.from({ length: count }, (_, at) => ({ piece: text.slice(at * size, (at + 1) * size), more: at + 1 < count }));
}

/** Puts pieces back together: the whole text with the last piece, null before it. */
export function joiner(): (part: Piece) => string | null {
  let held: string[] = [];
  return ({ piece, more }) => {
    held.push(piece);
    if (more) {
      return null;
    }
    const whole = held.join("");
    held = [];
    return whole;
  };
}

/** Terminal screen patterns that more than one harness uses. */
export const SharedTuiBox = {
  Rounded: /^[\s\-_=─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯▔▁|+]*$/u,
} as const;

export const SharedTuiLine = {
  Shortcuts: /\? for shortcuts/i,
} as const;

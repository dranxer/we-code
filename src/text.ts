/** Model output and file text must not be able to move the cursor or fake an approval prompt. */
export const clean = (s: string) =>
  s.replace(/\r\n/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "\u{fffd}").replace(/\t/g, "  ");

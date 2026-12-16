import { useLayoutEffect, useRef, useState } from "react";

// Thousands separators on an amount as typed: "940789463.9" → "940,789,463.9". Keeps a trailing
// "." or trailing zeros ("1.50") so a decimal can be typed; leaves anything not numeric alone.
export function groupDigits(text) {
  const s = String(text ?? "");
  const m = s.match(/^(-?)(\d*)(\.\d*)?$/);
  if (!m) return s;
  return `${m[1]}${m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${m[3] || ""}`;
}

// What an amount field's text means without its commas: digits, one ".", and a leading "-" when
// signed. Other characters (spaces, currency signs, a second ".") are dropped.
export function cleanAmount(text, signed = false) {
  let s = String(text ?? "").replace(/[^0-9.-]/g, "");
  const neg = signed && s.startsWith("-");
  s = s.replace(/-/g, "");
  const dot = s.indexOf(".");
  if (dot >= 0) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, "");
  return (neg ? "-" : "") + s;
}

/**
 * An amount input shown with thousands separators. onChange gets the text without commas
 * ("940789463.9", "", "12."), so callers parse it as before. While the field has focus it shows
 * what was typed (so "1.0" can become "1.05"); otherwise the value it was given, grouped. The caret
 * stays after the same digit as commas come and go.
 */
export default function AmountInput({ value, onChange, signed = false, className = "", ...rest }) {
  const ref = useRef(null);
  const [text, setText] = useState(null); // what was typed, while focused
  const caret = useRef(null); // digits (and "." / "-") before the caret, to restore after a regroup
  const shown = groupDigits(text ?? (value === undefined || value === null ? "" : String(value)));

  useLayoutEffect(() => {
    const el = ref.current;
    if (caret.current === null || !el || document.activeElement !== el) return;
    let n = caret.current;
    let pos = 0;
    while (pos < shown.length && n > 0) {
      if (shown[pos] !== ",") n--;
      pos++;
    }
    el.setSelectionRange(pos, pos);
    caret.current = null;
  }, [shown]);

  return (
    <input
      {...rest}
      ref={ref}
      value={shown}
      inputMode="decimal"
      onFocus={(e) => {
        setText(cleanAmount(e.target.value, signed));
        rest.onFocus?.(e);
      }}
      onBlur={(e) => {
        setText(null);
        rest.onBlur?.(e);
      }}
      onChange={(e) => {
        const before = e.target.value.slice(0, e.target.selectionStart ?? e.target.value.length);
        caret.current = cleanAmount(before, signed).length;
        const raw = cleanAmount(e.target.value, signed);
        setText(raw);
        onChange(raw);
      }}
      className={`text-right font-mono tabular ${className}`}
    />
  );
}

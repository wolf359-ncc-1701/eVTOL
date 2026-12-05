// Some compatibility gateways prefix the final answer with private tagged text.
// Only interpret leading envelopes. Literal markup inside a Markdown example stays literal.
export function publicAnswer(value, partial = false) {
  if (typeof value !== 'string') return '';
  let s = value;
  for (;;) {
    const match = /^\s*<(think|thinking|analysis)>/i.exec(s);
    if (!match) break;
    const close = new RegExp('</' + match[1] + '>', 'i').exec(s);
    if (!close) return '';
    s = s.slice(close.index + close[0].length).trimStart();
  }
  if (
    partial &&
    ['<think>', '<thinking>', '<analysis>'].some((tag) =>
      tag.startsWith(s.trim().toLowerCase()),
    )
  )
    return '';
  return s;
}

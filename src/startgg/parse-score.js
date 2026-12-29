// Reads the score out of start.gg's `displayScore`, which looks like
// "Solary | Yasha 2 - tako956402 1": each entrant's full name, then their
// score. Names and team tags often contain digits, so they are matched and
// skipped instead of taking the first two numbers in the text.
//
// Returns [score for entrant 1, score for entrant 2], or [null, null] when
// there is no score to read ("DQ", unplayed) or the text isn't as expected.
const NONE = [null, null];
const NUMBER = /^-?\d+$/;

function readInOrder(text, first, second) {
  const start = `${first} `;
  if (!text.startsWith(start)) return null;
  const rest = text.slice(start.length);
  const middle = ` - ${second} `;
  const at = rest.indexOf(middle);
  if (at === -1) return null;
  const scores = [rest.slice(0, at), rest.slice(at + middle.length)].map((s) => s.trim());
  return scores.every((s) => NUMBER.test(s)) ? scores.map(Number) : null;
}

function parseDisplayScore(displayScore, name1, name2) {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const text = clean(displayScore);
  if (!text) return NONE;

  const plain = /^(-?\d+) ?- ?(-?\d+)$/.exec(text);
  if (plain) return [Number(plain[1]), Number(plain[2])];

  const [a, b] = [clean(name1), clean(name2)];
  if (!a || !b) return NONE;
  const inOrder = readInOrder(text, a, b);
  if (inOrder) return inOrder;
  const swapped = readInOrder(text, b, a);
  return swapped ? [swapped[1], swapped[0]] : NONE;
}

module.exports = { parseDisplayScore };

import type { OptionChoice } from '$lib/types';

// Best-effort masking of secrets in notification text, which ends up on lock screens and at
// push providers. The user approves or denies commands from this text, so one rule bounds what a
// mask may do: it replaces characters of a single plain token and nothing else. Quotes, spaces,
// separators, redirects and substitutions are never part of a plain token, so they always stay.
// The pending request keeps the real data.toolInput for the authenticated Decide screen.

const MASK = '[masked]';

const PLAIN = String.raw`[\w./+=~%@:,-]`;
const ONLY_PLAIN = new RegExp(`^${PLAIN}+$`);
const TOKEN = `(${PLAIN}+)`;

// The one opening quote a value may have. It stays outside the mask.
const QUOTE = `["']?`;
// MAX_TOKENS and PASSWORD_FILE do not match: the name has to end in the secret word.
const NAME = String.raw`(?<![\w-])[\w-]*(?:token|secret|passw(?:or)?d|pwd|(?:api|access|secret|private|auth|client)[-_]?key)`;
// "=" takes a space on both sides or on neither: in "TOKEN= run" the next word is a command.
const EQUALS = `${QUOTE}(?:=| = )${QUOTE}`;
const COLON = String.raw`${QUOTE}[ \t]*:[ \t]*${QUOTE}`;
const FLAG = String.raw`--(?:password|passwd|token|api-?key|access-token|auth-token|client-secret)`;
const AUTHORIZATION = String.raw`authorization${QUOTE}[ \t]*[:=][ \t]*`;

/**
 * Each pattern captures a label, which stays, and the plain token right after it, which is masked
 * if it has at least `min` characters and, where `digit` is set, a digit.
 */
const LABELLED = [
  {
    min: 8,
    pattern: String.raw`(${AUTHORIZATION}${QUOTE}(?:bearer|basic|token|apikey)[ \t]+${QUOTE})${TOKEN}`,
  },
  { digit: true, min: 8, pattern: `(${AUTHORIZATION}${QUOTE})${TOKEN}` },
  { digit: true, min: 16, pattern: String.raw`\b(bearer[ \t]+${QUOTE})${TOKEN}` },
  { min: 6, pattern: `(${NAME}${EQUALS})${TOKEN}` },
  // STRIPE_KEY=value, upper case only: sort_key and cache_key are ordinary
  {
    flags: 'g',
    min: 6,
    pattern: String.raw`((?<![\w-])[A-Z][A-Z0-9_]*_KEY${EQUALS})${TOKEN}`,
  },
  // A digit is needed here so that prose is left alone.
  { digit: true, min: 8, pattern: `(${NAME}${COLON})${TOKEN}` },
  { min: 6, pattern: String.raw`(${FLAG}[ \t]+${QUOTE})(?!-)${TOKEN}` },
  // The password in scheme://user:password@host
  {
    min: 1,
    pattern: String.raw`((?<![a-z\d+.-])[a-z][a-z\d+.-]*://[^\s/:@"'$]*:)([\w.+=~%:,-]+)(?=@)`,
    url: true,
  },
].map(({ flags = 'gi', pattern, ...rule }) => ({ ...rule, pattern: new RegExp(pattern, flags) }));

// A Cookie header holds name=value pairs separated by "; ". Each value is its own token.
const COOKIE = new RegExp(String.raw`\b(?:set-)?cookie${COLON}`, 'gi');
const COOKIE_PAIR = new RegExp(String.raw`[\w.%~+-]+=${QUOTE}(?=(${PLAIN}*))`, 'y');
const COOKIE_MIN = 4;

// Keys recognisable by their own shape, wherever they appear.
const KNOWN_KEYS = new RegExp(
  `(?<![\\w-])(?:${[
    String.raw`sk-(?=[\w-]*\d)[\w-]{16,}`,
    String.raw`[sr]k_(?:live|test)_[A-Za-z0-9]{10,}`,
    String.raw`gh[pousr]_[A-Za-z0-9]{16,}`,
    String.raw`github_pat_\w{20,}`,
    String.raw`xox[abprs]-[A-Za-z0-9-]{10,}`,
    String.raw`AIza[\w-]{16,}`,
    String.raw`A[KS]IA[A-Z0-9]{16}`,
    String.raw`eyJ[\w-]{8,}\.[\w-]{4,}(?:\.[\w-]*)?`,
  ].join('|')})`,
  'g'
);

/** Masks what the user reads on each choice. The id is what gets sent back, so it stays. */
export function maskOptions(options: OptionChoice[]): OptionChoice[] {
  return options.map((option) => ({
    ...option,
    ...(typeof option.label === 'string' && { label: maskSecrets(option.label) }),
    ...(typeof option.hint === 'string' && { hint: maskSecrets(option.hint) }),
  }));
}

/** Replaces each secret with the mask. Everything else comes back exactly as it was. */
export function maskSecrets(text: string): string {
  const spans = [
    ...labelledSpans(text),
    ...cookieSpans(text),
    ...Array.from(text.matchAll(KNOWN_KEYS), (m) => [m.index, m.index + m[0].length]),
  ]
    // The one gate every mask passes, whichever pattern found it.
    .filter(([from, to]) => ONLY_PLAIN.test(text.slice(from, to)))
    .sort(([a], [b]) => a - b);

  let masked = '';
  let end = 0;
  for (const [from, to] of spans) {
    // Spans that touch or overlap are one run of plain characters, so they share a mask.
    if (masked && from <= end) {
      end = Math.max(end, to);
    } else {
      masked += text.slice(end, from) + MASK;
      end = to;
    }
  }
  return masked + text.slice(end);
}

/** Masks every string in a JSON value. Keys and other types stay as they are. */
export function maskStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return maskSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(maskStrings);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskStrings(v)]));
  }
  return value;
}

function cookieSpans(text: string): number[][] {
  const spans: number[][] = [];
  const labels = new RegExp(COOKIE);
  while (labels.exec(text)) {
    let at = labels.lastIndex;
    for (;;) {
      COOKIE_PAIR.lastIndex = at;
      const pair = COOKIE_PAIR.exec(text);
      if (!pair) {
        break;
      }
      const from = COOKIE_PAIR.lastIndex;
      const to = from + pair[1].length;
      if (to - from >= COOKIE_MIN) {
        spans.push([from, to]);
      }
      at = to;
      if (text.slice(to, to + 2) !== '; ') {
        break;
      }
      at += 2;
    }
    // Carry on after the pairs, so that none is read twice.
    labels.lastIndex = at;
  }
  return spans;
}

/** Whether the token is a path, a property such as process.env.NAME, or a call or index. */
function isReference(token: string, next: string): boolean {
  const bare = token.replace(/(?<![.,:])[.,:]+$/, '');
  return (
    /^(?:(?:~|\.{1,2})\/|\/[\w.-]+\/)/.test(bare) ||
    /^[A-Za-z_]+(?:\.[A-Za-z_]+)+$/.test(bare) ||
    ((next === '(' || next === '[') && /^[A-Za-z_][\w.]*$/.test(bare))
  );
}

function labelledSpans(text: string): number[][] {
  return LABELLED.flatMap(({ digit, min, pattern, url }) =>
    Array.from(text.matchAll(pattern)).flatMap((match) => {
      const [whole, label, token] = match;
      const to = match.index + whole.length;
      const skip =
        token.length < min ||
        (digit && !/\d/.test(token)) ||
        (!url &&
          (token.startsWith('=') ||
            isReference(token, text.charAt(to)) ||
            // docker build --secret=id=npmrc,src=.npmrc names a mount, not a secret.
            (label === '--secret=' && token.startsWith('id='))));
      return skip ? [] : [[match.index + label.length, to]];
    })
  );
}

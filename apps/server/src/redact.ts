// Secret redaction for AI-authored free text before it is persisted to technical logs,
// deployment records, approvals and comments. Defence-in-depth: the skill also instructs the AI
// never to write secrets, but we never rely on that alone.
const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED]"],
  [/\bey[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED JWT]"],
  [/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [REDACTED]"],
  // key: value / key = value where the key name signals a secret.
  [/((?:api[_-]?key|secret|password|passwd|token|access[_-]?key|private[_-]?key)\s*[=:]\s*)(["']?)[^\s"']{6,}\2/gi, "$1[REDACTED]"],
];

export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

// Redact selected string fields of an object in place-free (returns a copy).
export function redactFields<T extends Record<string, unknown>>(value: T, fields: Array<keyof T>): T {
  const copy = { ...value };
  for (const field of fields) if (typeof copy[field] === "string") (copy[field] as unknown) = redactSecrets(copy[field] as string);
  return copy;
}

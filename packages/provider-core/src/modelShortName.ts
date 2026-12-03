const FAMILY_PREFIXES = ["Claude ", "GPT-", "GPT ", "Gemini ", "Muse ", "Grok "] as const;

// Words that describe a variant within a family rather than name a model. Off the
// family's native provider there is no icon saying which family "4 Pro" belongs to.
const VARIANT_WORDS = new Set([
  "pro",
  "flash",
  "mini",
  "max",
  "lite",
  "nano",
  "ultra",
  "plus",
  "fast",
  "turbo",
  "preview",
  "latest",
  "thinking",
  "reasoning",
  "build",
  "code",
  "image",
  "vision",
  "audio",
  "live",
  "custom",
  "tools",
  "exp",
  "experimental",
  "chat",
  "tts",
  "stt",
  "non",
  "transcribe",
]);

const VERSION = /^v?\d+(?:\.\d+)*[a-z]?$/i;

const VENDOR_PREFIX = /^[A-Z][\w.&\- ]{0,24}: (?=\S)/;
const LEADING_BRACKET_PREFIX = /^\s*(?:\[[^[\]]+\]\s*)+(?=\S)/;

/** Drops provider/plan tags such as `[QwenCloud Token Plan] ` when a model name follows. */
export function stripLeadingModelTag(name: string): string {
  return name.replace(LEADING_BRACKET_PREFIX, "");
}

/** Strips leading bracket tags and an optional repeating sub-provider qualifier. */
export function stripLeadingModelQualifier(
  name: string,
  qualifier: string | null | undefined,
): string {
  const unbracketed = stripLeadingModelTag(name);
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) {
    return unbracketed;
  }

  const escaped = trimmedQualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return unbracketed.replace(pattern, "").trim() || unbracketed;
}

export function modelShortName(
  name: string,
  nativeFamilies: ReadonlyArray<string>,
): string | undefined {
  const unbracketed = stripLeadingModelTag(name);
  const unprefixed = unbracketed.replace(VENDOR_PREFIX, "");
  const short =
    withoutFamily(unprefixed, nativeFamilies) ??
    (namesModel(unprefixed) ? unprefixed : unbracketed);
  return short === name ? undefined : short;
}

function withoutFamily(name: string, nativeFamilies: ReadonlyArray<string>): string | undefined {
  const prefix = FAMILY_PREFIXES.find((candidate) => name.startsWith(candidate));
  if (!prefix) return undefined;
  const rest = name.slice(prefix.length).trim();
  const keep = nativeFamilies.includes(prefix)
    ? nonVersionWords(rest).length > 0
    : namesModel(rest);
  if (!keep) return undefined;
  return /\s/.test(rest) ? rest : rest.replaceAll("-", " ");
}

function nonVersionWords(text: string): ReadonlyArray<string> {
  return text
    .replace(/\(.*?\)/g, " ")
    .split(/[\s-]+/)
    .filter((word) => word.length > 0 && !VERSION.test(word));
}

function namesModel(text: string): boolean {
  return nonVersionWords(text).some((word) => !VARIANT_WORDS.has(word.toLowerCase()));
}

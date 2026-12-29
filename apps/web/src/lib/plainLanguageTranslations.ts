import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages } from "gt-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "../state/query";
import { serverEnvironment } from "../state/server";

const STORAGE_KEY = "t3code:plain-language-translations:v1";
const MAX_STORED_ENTRIES = 250;

interface StoredPlainLanguageTranslation {
  readonly sourceHash: string;
  readonly translatedText: string;
  readonly view: "original" | "translated";
  readonly model: string | null;
  readonly updatedAt: number;
}

export interface PlainLanguageTranslationState {
  readonly status: "idle" | "translating" | "ready";
  readonly view: "original" | "translated";
  readonly translatedText: string | null;
  readonly model: string | null;
  readonly error: string | null;
}

const IDLE_STATE: PlainLanguageTranslationState = Object.freeze({
  status: "idle",
  view: "original",
  translatedText: null,
  model: null,
  error: null,
});

function hashSourceText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

const listeners = new Set<() => void>();
const storedEntries = new Map<string, StoredPlainLanguageTranslation>();
const inFlightKeys = new Set<string>();
const errorsByKey = new Map<string, string>();
const snapshotCache = new Map<
  string,
  { readonly hash: string; readonly state: PlainLanguageTranslationState }
>();
let hydrated = false;

function emit() {
  snapshotCache.clear();
  for (const listener of listeners) {
    listener();
  }
}

function hydrateFromStorage() {
  if (hydrated) return;
  hydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      if (
        typeof record.sourceHash !== "string" ||
        typeof record.translatedText !== "string" ||
        (record.view !== "original" && record.view !== "translated") ||
        typeof record.updatedAt !== "number"
      ) {
        continue;
      }
      storedEntries.set(key, {
        sourceHash: record.sourceHash,
        translatedText: record.translatedText,
        view: record.view,
        model: typeof record.model === "string" ? record.model : null,
        updatedAt: record.updatedAt,
      });
    }
  } catch {
    // Ignore malformed or unavailable localStorage; start with an empty cache.
  }
}

function persistToStorage() {
  if (typeof window === "undefined") return;
  const sorted = [...storedEntries.entries()].toSorted((a, b) => b[1].updatedAt - a[1].updatedAt);
  if (sorted.length > MAX_STORED_ENTRIES) {
    const kept = sorted.slice(0, MAX_STORED_ENTRIES);
    storedEntries.clear();
    for (const [key, entry] of kept) storedEntries.set(key, entry);
  }
  const write = (entries: ReadonlyArray<readonly [string, StoredPlainLanguageTranslation]>) => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  };
  try {
    write([...storedEntries.entries()]);
  } catch {
    // Storage quota exceeded: keep the newest half and retry once.
    const trimmed = [...storedEntries.entries()]
      .toSorted((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, Math.max(1, Math.floor(storedEntries.size / 2)));
    storedEntries.clear();
    for (const [key, entry] of trimmed) storedEntries.set(key, entry);
    try {
      write(trimmed);
    } catch {
      // Give up silently if storage is disabled or still full.
    }
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getPlainLanguageTranslation(
  key: string,
  sourceText: string,
): PlainLanguageTranslationState {
  hydrateFromStorage();
  const hash = hashSourceText(sourceText);
  const cached = snapshotCache.get(key);
  if (cached && cached.hash === hash) {
    return cached.state;
  }

  const stored = storedEntries.get(key);
  const matchingStored = stored && stored.sourceHash === hash ? stored : undefined;
  const translating = inFlightKeys.has(key);
  const error = errorsByKey.get(key) ?? null;

  if (!translating && !matchingStored && error === null) {
    snapshotCache.set(key, { hash, state: IDLE_STATE });
    return IDLE_STATE;
  }

  const state: PlainLanguageTranslationState = Object.freeze({
    status: translating ? "translating" : matchingStored ? "ready" : "idle",
    view: matchingStored ? matchingStored.view : "original",
    translatedText: matchingStored ? matchingStored.translatedText : null,
    model: matchingStored ? matchingStored.model : null,
    error,
  });
  snapshotCache.set(key, { hash, state });
  return state;
}

export function usePlainLanguageTranslation(
  key: string,
  sourceText: string,
): PlainLanguageTranslationState {
  return useSyncExternalStore(
    subscribe,
    () => getPlainLanguageTranslation(key, sourceText),
    () => IDLE_STATE,
  );
}

export async function togglePlainLanguageTranslation(input: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly sourceText: string;
  readonly force?: boolean;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  hydrateFromStorage();
  const { key, environmentId, sourceText, force = false } = input;
  if (inFlightKeys.has(key)) {
    return { ok: true };
  }
  const hash = hashSourceText(sourceText);
  const existing = storedEntries.get(key);

  if (!force && existing && existing.sourceHash === hash) {
    storedEntries.set(key, {
      ...existing,
      view: existing.view === "translated" ? "original" : "translated",
      updatedAt: Date.now(),
    });
    errorsByKey.delete(key);
    persistToStorage();
    emit();
    return { ok: true };
  }

  inFlightKeys.add(key);
  errorsByKey.delete(key);
  emit();

  try {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.translatePlainLanguage,
      { environmentId, input: { text: sourceText } },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      storedEntries.set(key, {
        sourceHash: hash,
        translatedText: result.value.text,
        view: "translated",
        model: result.value.modelSelection.model,
        updatedAt: Date.now(),
      });
      errorsByKey.delete(key);
      persistToStorage();
      return { ok: true };
    }
    const error = formatEnvironmentQueryError(result.cause, await getMessages());
    errorsByKey.set(key, error);
    return { ok: false, error };
  } finally {
    inFlightKeys.delete(key);
    emit();
  }
}

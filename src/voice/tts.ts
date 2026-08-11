
/**
 * Streaming ElevenLabs TTS — fast first audio + breath pauses between phrases.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { env } from "../config.js";

export type TtsHandlers = {
  onPcm: (pcm: Buffer) => void;
  onStart?: () => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
};

/**
 * Vocal delivery style per line, mapped to ElevenLabs voice_settings.
 * "warm" = rapport/mood lines (more expressive), "serious" = compliance/
 * ending lines (flatter, more consistent), "neutral" = everything else.
 */
export type VoiceTone = "warm" | "neutral" | "serious";

const VOICE_SETTINGS: Record<VoiceTone, { stability: number; style: number }> = {
  warm: { stability: 0.3, style: 0.25 },
  neutral: { stability: 0.35, style: 0.15 },
  serious: { stability: 0.55, style: 0.05 },
};

const SAMPLE_RATE = 16_000;
/** ~180ms of silence between clauses — feels like a breath, not dead air. */
const BREATH_MS = 180;
/** Flush PCM as soon as we have ~10ms (keeps TTFB low). */
const FLUSH_BYTES = 320;
/** Script is a small fixed set of lines — this just guards against unbounded growth. */
const MAX_CACHE_ENTRIES = 300;

const cache = new Map<string, Buffer>();

/**
 * Disk-backed cache survives server restarts (single-instance only — a horizontally
 * scaled deployment would need a shared store like Redis instead of local files).
 */
const CACHE_DIR = path.join(process.cwd(), "cache", "tts");
const MANIFEST_FILE = path.join(CACHE_DIR, "manifest.json");

function textHash(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex");
}

/** Same text under two different tones produces different audio — key on both. */
function cacheKeyFor(tone: VoiceTone, text: string): string {
  return `${tone}::${text}`;
}

function readManifest(): Record<string, string> {
  try {
    if (!fs.existsSync(MANIFEST_FILE)) return {};
    return JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function loadDiskCache(): void {
  const manifest = readManifest();
  for (const [hash, cacheKey] of Object.entries(manifest)) {
    if (cache.size >= MAX_CACHE_ENTRIES) break;
    try {
      const file = path.join(CACHE_DIR, `${hash}.pcm`);
      if (fs.existsSync(file)) cache.set(cacheKey, fs.readFileSync(file));
    } catch {
      /* skip corrupt entry */
    }
  }
  if (cache.size) console.log(`[tts] loaded ${cache.size} cached line(s) from disk`);
}

function saveToDisk(cacheKey: string, buf: Buffer): void {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    const hash = textHash(cacheKey);
    const file = path.join(CACHE_DIR, `${hash}.pcm`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
    const manifest = readManifest();
    if (!manifest[hash]) {
      manifest[hash] = cacheKey;
      fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2));
    }
  } catch (e) {
    console.error("[tts] disk cache save failed", e);
  }
}

loadDiskCache();

function silencePcm(ms: number): Buffer {
  const samples = Math.floor((SAMPLE_RATE * ms) / 1000);
  return Buffer.alloc(samples * 2); // int16 mono zeros
}

/**
 * Split on sentence / clause boundaries so long lines breathe.
 * Keeps short replies as one chunk for speed.
 */
export function splitBreathPhrases(text: string): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  if (cleaned.length < 70) return [cleaned];

  // Split on . ! ? or em/en dash clause breaks, keep punctuation
  const raw = cleaned
    .split(/(?<=[.!?])\s+|(?:\s*[—–]\s*)/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Merge tiny fragments so we don't over-chop
  const out: string[] = [];
  for (const part of raw) {
    if (out.length && out[out.length - 1].length < 28) {
      out[out.length - 1] = `${out[out.length - 1]} ${part}`.trim();
    } else {
      out.push(part);
    }
  }
  return out.length ? out : [cleaned];
}

export class TtsPlayer {
  private abort: AbortController | null = null;
  private speaking = false;

  isSpeaking(): boolean {
    return this.speaking;
  }

  interrupt(): void {
    this.abort?.abort();
    this.abort = null;
    this.speaking = false;
  }

  /** Warm cache for a line so first call is instant. Must match the tone it'll actually be spoken with. */
  async warm(text: string, tone: VoiceTone = "neutral"): Promise<void> {
    const phrases = splitBreathPhrases(text);
    await Promise.all(
      phrases.map((p) => this.fetchPcm(p, tone, new AbortController().signal).catch(() => null)),
    );
  }

  async speak(text: string, handlers: TtsHandlers, tone: VoiceTone = "neutral"): Promise<void> {
    this.interrupt();
    const ac = new AbortController();
    this.abort = ac;
    this.speaking = true;
    handlers.onStart?.();

    try {
      const phrases = splitBreathPhrases(text);
      for (let i = 0; i < phrases.length; i++) {
        if (ac.signal.aborted) return;

        // Breath between phrases (not before the first — that would add latency)
        if (i > 0) {
          handlers.onPcm(silencePcm(BREATH_MS));
        }

        await this.streamPhrase(phrases[i], tone, ac.signal, handlers);
      }

      if (!ac.signal.aborted) handlers.onDone?.();
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      handlers.onError?.(e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (this.abort === ac) {
        this.speaking = false;
        this.abort = null;
      }
    }
  }

  private async streamPhrase(
    text: string,
    tone: VoiceTone,
    signal: AbortSignal,
    handlers: TtsHandlers,
  ): Promise<void> {
    const cached = cache.get(cacheKeyFor(tone, text));
    if (cached) {
      // Stream cache in small frames so barge-in can still cut mid-line
      const frame = 3200; // 100ms
      for (let i = 0; i < cached.length; i += frame) {
        if (signal.aborted) return;
        const end = Math.min(i + frame, cached.length - (cached.length % 2));
        if (end > i) handlers.onPcm(cached.subarray(i, end));
        // yield to event loop
        await new Promise((r) => setImmediate(r));
      }
      return;
    }

    await this.streamFromApi(text, tone, signal, handlers);
  }

  private async fetchPcm(text: string, tone: VoiceTone, signal: AbortSignal): Promise<Buffer> {
    const key = cacheKeyFor(tone, text);
    const hit = cache.get(key);
    if (hit) return hit;

    // Pre-warm path: nobody is waiting on this audio, so drop the aggressive
    // latency optimization ElevenLabs applies at level 4 — it trades prosody
    // quality for time-to-first-byte, which only matters when synthesizing
    // live mid-call. Since almost every line is served from this cache, this
    // buys better-sounding speech at zero runtime cost.
    const url =
      `https://api.elevenlabs.io/v1/text-to-speech/${env.ELEVENLABS_VOICE_ID}/stream` +
      `?output_format=pcm_16000&optimize_streaming_latency=0`;

    const res = await fetch(url, {
      method: "POST",
      signal,
      headers: {
        "xi-api-key": env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/octet-stream",
      },
      body: JSON.stringify({
        text,
        model_id: env.ELEVENLABS_MODEL_ID,
        voice_settings: {
          ...VOICE_SETTINGS[tone],
          similarity_boost: 0.7,
          use_speaker_boost: false,
        },
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`ElevenLabs ${res.status}: ${await res.text()}`);
    }

    const chunks: Buffer[] = [];
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) chunks.push(Buffer.from(value));
    }
    let buf = Buffer.concat(chunks);
    if (buf.length % 2) buf = buf.subarray(0, buf.length - 1);
    if (buf.length > 100 && cache.size < MAX_CACHE_ENTRIES) {
      cache.set(key, buf);
      saveToDisk(key, buf);
    }
    return buf;
  }

  private async streamFromApi(
    text: string,
    tone: VoiceTone,
    signal: AbortSignal,
    handlers: TtsHandlers,
  ): Promise<void> {
    const url =
      `https://api.elevenlabs.io/v1/text-to-speech/${env.ELEVENLABS_VOICE_ID}/stream` +
      `?output_format=pcm_16000&optimize_streaming_latency=4`;

    const res = await fetch(url, {
      method: "POST",
      signal,
      headers: {
        "xi-api-key": env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/octet-stream",
      },
      body: JSON.stringify({
        text,
        model_id: env.ELEVENLABS_MODEL_ID,
        voice_settings: {
          ...VOICE_SETTINGS[tone],
          similarity_boost: 0.7,
          use_speaker_boost: false,
        },
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`ElevenLabs ${res.status}: ${await res.text()}`);
    }

    const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ctype.includes("application/json")) {
      throw new Error(`ElevenLabs JSON: ${await res.text()}`);
    }

    const reader = res.body.getReader();
    let pending = Buffer.alloc(0);
    let first = true;
    const collected: Buffer[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) break;
      if (!value?.byteLength) continue;

      const chunk = Buffer.from(value);
      if (first && chunk[0] === 0x7b) {
        throw new Error(`ElevenLabs error: ${chunk.toString("utf8").slice(0, 180)}`);
      }
      first = false;

      collected.push(chunk);
      pending = Buffer.concat([pending, chunk]);
      const even = pending.length - (pending.length % 2);
      if (even >= FLUSH_BYTES) {
        handlers.onPcm(pending.subarray(0, even));
        pending = pending.subarray(even);
      }
    }

    const even = pending.length - (pending.length % 2);
    if (even > 0 && !signal.aborted) {
      handlers.onPcm(pending.subarray(0, even));
    }

    // Cache full phrase for next time
    if (!signal.aborted && collected.length && cache.size < MAX_CACHE_ENTRIES) {
      let full = Buffer.concat(collected);
      if (full.length % 2) full = full.subarray(0, full.length - 1);
      if (full.length > 100) {
        const key = cacheKeyFor(tone, text);
        cache.set(key, full);
        saveToDisk(key, full);
      }
    }
  }
}

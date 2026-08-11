
/**
 * Pre-generates TTS audio for every fixed line the bot can possibly say,
 * so almost every reply during a real call is a cache hit (see tts.ts).
 * Runs once at server boot, in the background — must not block the server
 * from accepting connections.
 */

import { demoLead } from "../config.js";
import { toneFor } from "../gate/engine.js";
import {
  RAPPORT,
  REBUTTALS,
  SCRIPT,
  fill,
  fullLine,
  shortQuestion,
  type GateStep,
} from "../script/lines.js";
import { TtsPlayer, type VoiceTone } from "./tts.js";

const ALL_STEPS: GateStep[] = [
  "how_are_you",
  "pitch",
  "insurance_check_1",
  "state_confirm",
  "insurance_check_2",
  "transfer_consent",
  "transferring",
  "disqualified",
  "dnc",
  "ended",
];

/** Rapport-phase mood intents — matches the set toneFor() treats as "warm". */
const WARM_RAPPORT_KEYS = new Set(["greeting_back", "doing_well", "doing_ok", "doing_bad", "busy"]);

type ScriptLine = { text: string; tone: VoiceTone };

function collectScriptLines(): ScriptLine[] {
  const vars = demoLead();
  const byText = new Map<string, ScriptLine>();
  const add = (text: string, tone: VoiceTone) => {
    if (text) byText.set(`${tone}::${text}`, { text, tone });
  };

  // Gate questions/full lines — tone driven by the same rule the engine uses
  // (any step that isn't how_are_you gets "neutral" unless it's an ending line).
  for (const step of ALL_STEPS) {
    const endingStep = step === "disqualified" || step === "dnc" || step === "ended";
    const tone = toneFor(step, "other", endingStep);
    add(fullLine(step, vars), tone);
    add(shortQuestion(step, vars), tone);
  }

  // Rapport acks — warm if their key is a mood intent, neutral otherwise (who_first/why_first/fallback).
  for (const [key, text] of Object.entries(RAPPORT)) {
    add(fill(text, vars), WARM_RAPPORT_KEYS.has(key) ? "warm" : "neutral");
  }

  // Rebuttals fire mid-conversation, never at call-open or call-end — neutral.
  for (const variants of Object.values(REBUTTALS)) {
    for (const text of variants) add(fill(text, vars), "neutral");
  }

  add(SCRIPT.areYouThere, "neutral");
  add(SCRIPT.silenceHangup, "serious");
  add(SCRIPT.goodbye, "serious");
  add(SCRIPT.hostileEnd, "serious");
  add(SCRIPT.tooManyUnclear, "serious");

  return Array.from(byText.values());
}

export async function prewarmScript(
  log: (msg: string, meta?: Record<string, unknown>) => void = console.log,
): Promise<void> {
  const lines = collectScriptLines();
  const player = new TtsPlayer();
  const t0 = Date.now();

  const results = await Promise.allSettled(
    lines.map(({ text, tone }) => player.warm(text, tone)),
  );
  const failed = results.filter((r) => r.status === "rejected").length;

  log("tts_prewarm_done", {
    total: lines.length,
    failed,
    ms: Date.now() - t0,
  });
}

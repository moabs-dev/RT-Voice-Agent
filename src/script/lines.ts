
/**
 * Natural phone script — short, spoken English, not brochure copy.
 * Flow: how_are_you → pitch → coverage gates → transfer.
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import type { LeadVars } from "../config.js";

export type GateStep =
  | "how_are_you"
  | "pitch"
  | "insurance_check_1"
  | "state_confirm"
  | "insurance_check_2"
  | "transfer_consent"
  | "transferring"
  | "disqualified"
  | "dnc"
  | "ended";

export const STEP_LABELS: Record<GateStep, string> = {
  how_are_you: "Rapport",
  pitch: "Pitch + subsidy Q",
  insurance_check_1: "Coverage gate 1",
  state_confirm: "State confirm",
  insurance_check_2: "Coverage gate 2",
  transfer_consent: "Transfer consent",
  transferring: "Warm transfer",
  disqualified: "Disqualified",
  dnc: "Do not call",
  ended: "Ended",
};

export function fill(template: string, vars: LeadVars): string {
  return template
    .replace(/#FirstName#/g, vars.firstName)
    .replace(/#LastName#/g, vars.lastName)
    .replace(/#Rep#/g, vars.rep)
    .replace(/#State#/g, vars.state);
}

export const SCRIPT = {
  howAreYou: "Hi #FirstName#, how are you doing today?",

  howAreYouQ: "How are you doing today?",

  /** Intro + question — name once here for the normal path. */
  pitch:
    "This is #Rep# with Americas Health. Heads up — the call's recorded. Quick one: there's a free health subsidy through the Affordable Care Act a lot of people miss. Have you gotten that yet?",

  pitchQ: "Have you gotten that free health subsidy yet?",

  insuranceCheck1:
    "Cool. It's mainly for people who don't have Medicare, Medicaid, or insurance through work. You don't have any of those, right?",

  insuranceCheck1Q: "No Medicare, Medicaid, or work insurance — right?",

  stateConfirm: "And you're still in #State#, yeah?",

  stateConfirmQ: "Still in #State#?",

  insuranceCheck2:
    "Just double-checking — you don't have Medicare, Medicaid, or work insurance?",

  insuranceCheck2Q: "Still no Medicare, Medicaid, or work insurance?",

  transferConsent:
    "Alright, that's all I need. I'm gonna grab someone who can see what you might qualify for. That cool?",

  transferConsentQ: "Mind if I connect you real quick?",

  transferring: "Okay, one sec — connecting you now.",

  disqualified:
    "Gotcha — this one's only if you don't have Medicare, Medicaid, or work coverage. Appreciate your time.",

  stateMismatch:
    "Okay, thanks for telling me. We'll need your current state later. Take care.",

  goodbye: "Alright, thanks for your time. Bye.",

  /** No reply after bot finishes — check presence, then hang up. */
  areYouThere: "Hello? Are you still there?",

  silenceHangup: "Looks like I lost you — I'll hang up. Bye.",

  /** Abusive caller — end immediately, no further script attempts. */
  hostileEnd: "No problem — I'll let you go. Take care.",

  /** Caller never lands on a clear answer after repeated attempts — stop looping, end politely. */
  tooManyUnclear: "I'm not getting a clear answer, so I'll let you go for now — thanks for your time. Bye.",
} as const;

/** Short acks into the pitch — no double "glad / glad". */
export const RAPPORT = {
  greeting_back: "Hello — I'm good, thanks.",
  doing_well: "I'm good, thanks.",
  doing_ok: "Same here.",
  doing_bad: "Ah, sorry to hear that — I'll be quick.",
  busy: "All good, I'll be quick.",
  who_first: "It's #Rep# with Americas Health.",
  why_first: "Just a quick check on a health subsidy.",
  fallback: "Thanks for picking up.",
} as const;

/**
 * Rebuttal wording lives in content/rebuttals.json, not here — the client's
 * team can edit that file (add/reword phrasings) without touching any
 * TypeScript. This schema pins down which keys are required and validates
 * the file at startup, so a bad edit fails loudly at boot instead of
 * silently breaking a rebuttal mid-call.
 *
 * Each entry is one or more phrasings of the same approved rebuttal.
 * Variant [0] is the exact client-approved wording, always used the first
 * time an objection comes up. If the same objection repeats later in the
 * same call, pickRebuttal() steps to the next variant so the bot doesn't
 * read back the identical sentence verbatim. Compliance-critical lines
 * (dnc / disqualification) intentionally have only one variant — no
 * wording risk on those.
 */
const RebuttalsSchema = z.object({
  not_interested: z.array(z.string().min(1)).min(1),
  dnc: z.array(z.string().min(1)).min(1),
  pricing: z.array(z.string().min(1)).min(1),
  has_aca: z.array(z.string().min(1)).min(1),
  who_calling: z.array(z.string().min(1)).min(1),
  why_calling: z.array(z.string().min(1)).min(1),
  what_is_this: z.array(z.string().min(1)).min(1),
  how_got_number: z.array(z.string().min(1)).min(1),
  wrong_person: z.array(z.string().min(1)).min(1),
  has_medicare: z.array(z.string().min(1)).min(1),
  has_medicaid: z.array(z.string().min(1)).min(1),
  has_work_insurance: z.array(z.string().min(1)).min(1),
  scam_or_legit: z.array(z.string().min(1)).min(1),
  privacy_pushback: z.array(z.string().min(1)).min(1),
  already_covered: z.array(z.string().min(1)).min(1),
  maybe: z.array(z.string().min(1)).min(1),
  busy_gate: z.array(z.string().min(1)).min(1),
  frustrated_calls: z.array(z.string().min(1)).min(1),
  want_hangup: z.array(z.string().min(1)).min(1),
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REBUTTALS_FILE = path.join(__dirname, "content", "rebuttals.json");

function loadRebuttals(): z.infer<typeof RebuttalsSchema> {
  const raw = fs.readFileSync(REBUTTALS_FILE, "utf8");
  const result = RebuttalsSchema.safeParse(JSON.parse(raw));
  if (!result.success) {
    throw new Error(
      `Invalid rebuttals.json — fix the content before starting the bot:\n${result.error.message}`,
    );
  }
  return result.data;
}

export const REBUTTALS = loadRebuttals();

/**
 * Picks the wording for the nth time this rebuttal key has come up in a call
 * (0 = first time, uses the approved wording). Clamps to the last variant
 * once they run out rather than looping back to repeat an earlier one.
 */
export function pickRebuttal(
  key: keyof typeof REBUTTALS,
  useIndex: number,
  vars: LeadVars,
): string {
  const variants = REBUTTALS[key];
  const idx = Math.min(useIndex, variants.length - 1);
  return fill(variants[idx], vars);
}

export function fullLine(step: GateStep, vars: LeadVars): string {
  switch (step) {
    case "how_are_you":
      return fill(SCRIPT.howAreYou, vars);
    case "pitch":
      return fill(SCRIPT.pitch, vars);
    case "insurance_check_1":
      return fill(SCRIPT.insuranceCheck1, vars);
    case "state_confirm":
      return fill(SCRIPT.stateConfirm, vars);
    case "insurance_check_2":
      return fill(SCRIPT.insuranceCheck2, vars);
    case "transfer_consent":
      return fill(SCRIPT.transferConsent, vars);
    case "transferring":
      return SCRIPT.transferring;
    case "disqualified":
      return SCRIPT.disqualified;
    case "dnc":
      return REBUTTALS.dnc[0];
    default:
      return SCRIPT.goodbye;
  }
}

export function shortQuestion(step: GateStep, vars: LeadVars): string {
  switch (step) {
    case "how_are_you":
      return SCRIPT.howAreYouQ;
    case "pitch":
      return SCRIPT.pitchQ;
    case "insurance_check_1":
      return SCRIPT.insuranceCheck1Q;
    case "state_confirm":
      return fill(SCRIPT.stateConfirmQ, vars);
    case "insurance_check_2":
      return SCRIPT.insuranceCheck2Q;
    case "transfer_consent":
      return SCRIPT.transferConsentQ;
    default:
      return fullLine(step, vars);
  }
}

# RT Voice Agent

Real-time voice AI agent — Deepgram STT, LLM-assisted intent classification, scripted dialogue engine, and ElevenLabs TTS, with barge-in, full-script audio caching, and negation-aware NLU.

Talk to the gate bot from your browser mic. No Twilio. Warm transfer is simulated.

Modified from [github.com/mr-uzairnaseer/demo-bot](https://github.com/mr-uzairnaseer/demo-bot).

## What it demonstrates

- **Gate then transfer** — fixed script steps, double insurance check, OK required before transfer
- **Canned rebuttals** — not interested / DNC / pricing / already on ACA (LLM never invents pitch); wording lives in an editable JSON file, not code
- **Turn-taking** — commit on Deepgram `speech_final` (fast), `UtteranceEnd` only as noisy-line fallback
- **Per-step endpointing** — tighter on yes/no gates, slightly looser on consent / objections
- **Barge-in** — user speech while TTS plays kills generation + browser playback immediately; compliance-critical lines (the recording disclosure, the transfer hand-off) require a longer, clearer interruption before they can be cut off
- **Ambiguity** — low confidence / mushy answers get a clarifying question instead of an assumption
- **Negation-aware intent classification** — "no, I don't have Medicare" is correctly read as *not* having coverage, not as a positive claim
- **Full-script audio caching** — every line the bot can say is pre-generated once at boot (memory + disk-persisted), so replies during a call are near-instant instead of waiting on the TTS API
- **Graceful degradation** — hostile/abusive callers and dead-end conversations (repeated unclear answers) end the call politely instead of looping or continuing to push the script

## Setup

1. Copy `.env.example` → `.env` and fill keys (Deepgram, OpenRouter, ElevenLabs).
2. `npm install`
3. `npm run demo`
4. Open `http://localhost:3000` → **Start call** → allow microphone.

## Try

- Answer yes/no through the gate, then say **ok** on the transfer line.
- Interrupt mid-sentence — bot should stop talking right away (except during the recording disclosure / transfer lines, which need a clearer, sustained interruption).
- Say "not interested", ask about price, or "do not call".
- Mumble something vague — it should ask for a clear yes/no instead of advancing.
- Answer a coverage question in the negative ("no, I don't have Medicare") — it should correctly continue the call, not disqualify you.

## Architecture

```
Browser mic (public/app.js)
   │ WebSocket: binary audio + JSON control messages
   ▼
src/index.ts ──creates──▶ src/voice/demo-session.ts (per-call orchestrator)
                                │
        ┌───────────────┬──────┴──────┬────────────────┐
        ▼               ▼             ▼                ▼
  deepgram-stt.ts  turn-detector.ts  gate/engine.ts   tts.ts
  (speech → text)  (turn end /       (script state    (ElevenLabs,
                     barge-in)        machine)          cached)
                                          │
                                 llm/classifier.ts
                              (regex-first, LLM fallback,
                                 result cache)
```

Script content (`script/lines.ts`, `script/content/rebuttals.json`) is data, not logic — rewording it never requires touching the decision engine.

## Engineering notes (fine-tuning pass)

Starting from the base demo, this pass focused on making the bot faster, harder to distinguish from a human, and safe to hand to a non-engineer for script edits.

| Area | What changed | Key files |
|---|---|---|
| **Correctness** | Fixed negation-blind intent rules that misread "I don't have X" as "I have X" — was disqualifying qualified leads | `src/llm/classifier.ts` |
| **Speed** | Entire fixed script (61 lines) pre-generated once at boot, cached in memory + persisted to disk | `src/voice/prewarm.ts`, `src/voice/tts.ts`, `src/index.ts` |
| **Sounds less robotic** | Full audio quality on cached lines (vs. speed-optimized live mode); tone-varied voice delivery (warm/neutral/serious); rebuttals vary wording on repeat | `src/voice/tts.ts`, `src/gate/engine.ts`, `src/script/lines.ts` |
| **Latency** | Shared cache for LLM-based intent classification results, keyed by (step, phrase) | `src/llm/classifier.ts` |
| **Robustness** | Protected barge-in threshold for compliance-critical lines; hard cap on unresolved-answer loops; graceful exit for hostile callers; fixed a stale-turn barge-in bug | `src/voice/turn-detector.ts`, `src/script/endpointing.ts`, `src/gate/engine.ts`, `src/voice/demo-session.ts` |
| **Editable script** | Rebuttal wording moved out of code into a schema-validated JSON file | `src/script/content/rebuttals.json`, `src/script/lines.ts` |

## Known limitations

- Disk-backed caching is single-instance only — a horizontally scaled deployment would need a shared cache (e.g. Redis).
- The 4-attempt "unclear answer" cap and 5s silence timeout are reasonable defaults, not tuned from real call data.
- A third repeat of the same objection in one call reuses the second phrasing verbatim (only two variants exist per rebuttal).

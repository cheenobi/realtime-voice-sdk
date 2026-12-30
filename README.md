# Hyper Realtime Voice SDK (`@hyper/realtime-api`)

Universal low-latency voice streaming runtime and turn-taking engine with pluggable **STT**, **LLM**, and **TTS** providers, built for production telephony (SIP / Twilio) and real-time conversational AI agents.

Built by **[Rob McElvenny](https://github.com/cheenobi)** at **[Hyper, Inc.](https://usehyper.ai)**.

---

## Why This Exists

Off-the-shelf voice agent wrappers break in production on real phone calls: barge-in feels sluggish, overlapping responses collide, backchannels ("uh-huh", "yeah") falsely cancel tool calls, and vendors lock you into a single model stack.

`realtime-voice-sdk` separates **audio transport**, **turn-taking control**, and **provider adapters** into a deterministic TypeScript + Bun runtime that deploys cleanly on Kubernetes.

---

## Architecture

```text
src/
├── index.ts                      # WebSocket & HTTP server entry point
├── session.ts                    # Per-call streaming session orchestrator
├── sip-handler.ts                # SIP / Twilio HD Voice telephony bridge
├── turn-engine/                  # Deterministic conversational turn-taking
│   ├── turn-controller.ts        # Core state machine for speaking/listening turns
│   ├── interruption-classifier.ts# Distinguishes real barge-in vs. noise/backchannels
│   ├── backchannel-manager.ts    # Handles conversational acknowledgments cleanly
│   ├── response-lock.ts          # Prevents overlapping/duplicate LLM audio streams
│   ├── speech-queue.ts           # Ordered TTS playback & cancellation queue
│   ├── tool-confirmation-guard.ts# Safety gate before executing high-impact tools
│   └── latency-metrics.ts        # End-to-end p50/p95 turn latency instrumentation
├── providers/
│   ├── stt/                      # Deepgram streaming & raw WebSocket adapters
│   ├── llm/                      # Grok / OpenAI-compatible streaming adapters
│   └── tts/                      # ElevenLabs, OpenAI TTS, and self-hosted Coqui
└── utils/
    └── audio.ts                  # PCM / mulaw / resampling utilities
```

### Key Capabilities
- **Pluggable Pipeline:** Swap Deepgram STT, OpenAI/xAI streaming LLMs, and ElevenLabs/OpenAI/Coqui TTS without rewriting session orchestration.
- **Deterministic Turn Engine:** Explicit response locking, interruption classification, backchannel filtering, and tool-confirmation guards before executing external actions.
- **Telephony & HD Voice Ready:** Native SIP trunking and WebSocket media stream handling (`src/sip-handler.ts`).
- **Production Deployment:** Includes multi-stage `Dockerfile` / `Dockerfile.prod` and a Kubernetes `helm/` chart.

---

## Quick Start

```bash
cp .env.example .env
# Add your provider API keys to .env

bun install
bun run dev
```

---

## License & Commercial Use

Licensed under the **Business Source License 1.1 (BSL-1.1)** — see [LICENSE](./LICENSE).

- **Source-available:** Free to read, evaluate, test, and run in non-production environments.
- **Commercial / Production Use:** Requires a commercial license from **Hyper, Inc.**
- **Contact:** [hello@usehyper.ai](mailto:hello@usehyper.ai) · [https://usehyper.ai](https://usehyper.ai)

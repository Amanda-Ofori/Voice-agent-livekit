# LiveKit Voice Agent

A voice assistant for an industrial tank management company, built with [LiveKit Agents](https://docs.livekit.io/agents/). This repo also includes a local web page where you can talk to the agent through an animated face, and a dashboard that tracks its latency over time so you can see whether a model change made it faster or slower.

## Contents

- [Requirements](#requirements)
- [Setup](#setup)
- [Running](#running)
- [Fully local mode](#fully-local-mode)
- [The web UI](#the-web-ui)
- [Latency metrics](#latency-metrics)
- [Project layout](#project-layout)
- [Troubleshooting](#troubleshooting)
- [Resources](#resources)

## Requirements

- Python 3.13 or newer
- A [LiveKit Cloud](https://cloud.livekit.io) project, for its URL, API key and API secret
- A browser with microphone access, to use the web UI

## Setup

1. Install the dependencies:

   ```bash
   pip install -r requirements.txt
   ```

   If you use [uv](https://docs.astral.sh/uv/), run `uv pip install -r requirements.txt` instead.

2. Create a `.env` file in the project root with your LiveKit Cloud credentials:

   ```bash
   LIVEKIT_URL=wss://<your-project>.livekit.cloud
   LIVEKIT_API_KEY=<your-api-key>
   LIVEKIT_API_SECRET=<your-api-secret>
   ```

   You'll find these values in your project's settings on LiveKit Cloud. `.env` is gitignored, so they stay out of the repo.

## Running

Use two terminals.

**Terminal 1: the agent, with metrics recording**

```bash
python run_agent.py dev
```

**Terminal 2: the web UI**

```bash
python ui/server.py
```

Then open <http://localhost:8080>.

`run_agent.py` runs `agent.py` unchanged and saves the metrics from every reply. You can still start the agent with `python agent.py dev`, but then nothing is saved and the dashboard stays empty.

## Fully local mode

`agent_local.py` is a version of the agent that runs entirely on your own machine: no LiveKit Cloud, no paid model APIs and no usage limits. It uses the same instructions as `agent.py`, plus a few voice-style rules that help small local models give short spoken answers.

| Piece | Cloud (`agent.py`) | Local (`agent_local.py`) |
|---|---|---|
| Room / media server | LiveKit Cloud | Open-source LiveKit server (`--dev` mode) |
| Speech-to-text | AssemblyAI, Deepgram | Whisper (`distil-large-v3`) on your GPU |
| LLM | GPT-4.1-mini, Gemini | Ollama (`llama3.2`) |
| Text-to-speech | LiveKit Inference voices | Kokoro |
| Turn detector | LiveKit cloud model | LiveKit on-device model (`v1-mini`) |
| Noise cancellation | BVC | RNNoise, optional (BVC only works with LiveKit Cloud) |

### What you need

- Linux or WSL2 on an x86-64 machine
- [Ollama](https://ollama.com/download)
- An NVIDIA GPU with about 5 GB of free video memory (recommended). Without one, Whisper falls back to the CPU and replies come noticeably slower.
- About 3 GB of disk space for the models

### Setup (once)

```bash
bash local/setup.sh
```

This installs the extra Python packages from `requirements-local.txt` and downloads the LiveKit server, the Kokoro voice model and the Ollama LLM. Whisper downloads its model the first time the model server starts.

### Start everything

```bash
bash local/start.sh
```

This starts the LiveKit server, the local model server, the agent and the web UI in one terminal. Open <http://localhost:8080> and click **Start call**. The page header shows a **Local** badge. Press Ctrl+C to stop everything.

To start the pieces separately instead, for example to restart just the agent after editing it:

```bash
local/bin/livekit-server --dev --bind 0.0.0.0   # LiveKit server on :7880
python local/model_server.py                    # Whisper + Kokoro on :8100
python run_agent.py dev --local                 # the agent, with metrics recording
python ui/server.py --local                     # the web UI on :8080
```

### Changing models

Edit `.env.local`, then restart:

| Setting | What it controls | Examples |
|---|---|---|
| `LOCAL_STT_MODEL` | Whisper model | `small.en` (faster), `distil-large-v3` (default, more accurate), `large-v3` |
| `LOCAL_LLM_MODEL` | Ollama model; run `ollama pull <name>` first | `llama3.2` (default), `qwen2.5:7b`, `llama3.1:8b` |
| `LOCAL_TTS_VOICE` | Kokoro voice | `af_heart` (default), `af_bella`, `am_adam`, `bf_emma`, `bm_george` |
| `LOCAL_NOISE_FILTER` | Noise filter on your microphone audio | `rnnoise`, `off` |

### Noise filter (RNNoise)

LiveKit's BVC noise cancellation only works with LiveKit Cloud. In local mode you can use [RNNoise](https://github.com/xiph/rnnoise), a free, open-source filter, by setting `LOCAL_NOISE_FILTER=rnnoise` in `.env.local`. It's in `local/noise_filter.py`.

- **What it removes:** steady and non-speech background noise, such as fans, hum, keyboard and traffic.
- **What it doesn't remove:** other people's voices in the background. BVC does that; RNNoise treats them as speech.
- **Measured:** it silences noise-only stretches almost completely (about −60 dB) and costs about 2 ms of processing per 50 ms of audio. With moderate noise it helped Whisper hear a test sentence correctly. With very heavy noise it distorted the voice enough to make transcription worse.
- **Your browser already filters too.** The web page has the browser's own noise suppression turned on, so RNNoise is a second layer on top. If transcripts get worse with it on, set it to `off`.

Try a few calls with it on and a few with it off, and compare the transcripts.

### NVIDIA Broadcast (Windows, RTX GPUs)

[NVIDIA Broadcast](https://www.nvidia.com/en-us/geforce/broadcasting/broadcast-app/) is a free Windows app for RTX graphics cards that cleans your microphone on the GPU. It adds a virtual microphone called **Microphone (NVIDIA Broadcast)**, which the web page can use instead of your real mic.

1. Install NVIDIA Broadcast on Windows.
2. In the app, under **Microphone**, select your real microphone as the source and turn on **Noise Removal**.
3. On the **Talk** tab, choose **Microphone (NVIDIA Broadcast)** in the **Microphone** list. If the list only shows "Default microphone", start a call once and allow microphone access so the browser can show device names.

When you pick the NVIDIA Broadcast mic, the page turns off the browser's own noise filter so your voice isn't cleaned twice. You can turn it back on with the **Browser noise filter** checkbox. Consider also setting `LOCAL_NOISE_FILTER=off` in `.env.local`, so the audio is cleaned only once.

Because it runs before the browser, NVIDIA Broadcast works in both cloud and local mode. Your microphone choice is remembered in the browser.

Every model change shows up as its own row in the dashboard's **Compare model setups** table, next to the cloud setup, so you can compare speed directly.

### Trade-offs

- **Answer quality:** `llama3.2` is a small 3-billion-parameter model. It's fast, but it reasons less well than GPT-4.1-mini and sometimes makes things up, such as a name for itself. A 7–8B model such as `qwen2.5:7b` answers better and still fits on an 8 GB GPU, at some cost in speed.
- **Voice:** Kokoro sounds good but less natural than the paid voices.
- **No BVC and no backup models.** RNNoise covers background noise but not background voices.
- **Only reachable from your machine.** The `--dev` server uses well-known development keys (`devkey` / `secret`), so don't expose it to the internet.

### Measured speed (RTX 4060 laptop GPU)

| Stage | Time |
|---|---|
| Whisper `distil-large-v3`, one sentence | ~0.3 s |
| Ollama `llama3.2`, first token | 20–90 ms |
| Kokoro, first audio | ~0.45–0.55 s |

## The web UI

### Talk tab

A drawn face wearing a safety helmet stands in for the agent. Click **Start call** to talk to it.

- The mouth is a row of bars that move with the agent's voice.
- The eyes follow your cursor and blink.
- While the agent is thinking, the eyebrows go up and a thought bubble appears.
- A ring around the head glows with your microphone level, so you can see the agent hears you.
- Next to the face are a live transcript and a latency bar for each reply in the current call.

### Metrics tab

- **Headline numbers:** the median and slowest 10% (p90) of the total delay, turn detection, LLM first token and TTS first audio.
- **Delay breakdown chart:** one bar per reply, split into stages, with a line showing the total delay you heard (e2e). A big gap between the bar and the line means the agent was waiting on something outside those stages.
- **Compare model setups:** turns grouped by speech-to-text (STT), LLM and TTS combination, with the fastest marked. When you change a model in `agent.py`, the new combination appears as its own row, so you can compare it with the old one. Click a row to filter the whole dashboard to that setup.
- **Recent turns:** the numbers behind the chart, with what you said and what the agent replied.

The dashboard refreshes every 10 seconds while it's open.

## Latency metrics

### What each number means

All times are in milliseconds (ms). 1000 ms = 1 second.

| Metric | What it measures | Rough target |
|---|---|---|
| **e2e (heard delay)** | You stop talking → you start hearing the agent. This is the silence callers actually feel. | under 1 s feels natural, over 2–3 s feels slow |
| **Turn detection** (`end_of_turn_delay`) | You stop talking → the agent decides you've finished | 0.5–1 s |
| **LLM first token** (`llm_ttft`) | The LLM receives the request → it returns the first word of its reply | under ~700 ms |
| **TTS first audio** (`tts_ttfb`) | The first text reaches text-to-speech → the first audio comes back | under ~300 ms |
| **STT text** (`transcription_delay`) | You stop talking → the final transcript arrives | under ~500 ms |

The stages roughly add up to e2e. Whichever stage is largest is the one to work on. When preemptive generation is on, the LLM can start before turn detection finishes, so the stages can overlap and add up to more than e2e.

### Where it's stored

Every agent reply is saved as one row in a SQLite database at `data/metrics.db`. Each row holds:

- the timings above, plus a few smaller stages
- what you said and what the agent said
- the STT, LLM and TTS models that actually served that turn, so a switch to a backup model shows up in the data

`data/` is gitignored because the database contains call transcripts. To keep the database somewhere else, set the `VOICE_METRICS_DB` environment variable to a file path.

You can also open the database in any SQLite viewer, or query the UI server's JSON endpoints:

| Endpoint | Returns |
|---|---|
| `GET /api/turns?limit=500&room=<room>` | Recorded turns, oldest first |
| `GET /api/summary` | Overall stats and stats per model setup |
| `GET /api/sessions` | Recorded calls with their turn counts |

## Project layout

```
agent.py                 The voice agent: models, instructions, pipeline (LiveKit Cloud)
agent_local.py           Fully local version of the agent (same instructions)
run_agent.py             Starts either agent with metrics recording turned on
local/
  setup.sh               One-time download of local servers and models
  start.sh               Starts the whole local stack in one terminal
  model_server.py        Local Whisper (speech-to-text) + Kokoro (voice) server
  noise_filter.py        RNNoise noise filter for your microphone audio (optional)
  settings.py            Local-mode defaults, overridable in .env.local
monitoring/
  recorder.py            Captures each turn's metrics from the running agent
  store.py               SQLite storage and the stats used by the dashboard
ui/
  server.py              Serves the web page, call tokens and the metrics API
  static/                The web page (index.html, app.js, style.css)
data/metrics.db          Saved metrics, created on first run (gitignored)
requirements.txt         Python dependencies
requirements-local.txt   Extra dependencies for fully local mode
.env.local               Local-mode settings (gitignored)
```

The metrics code is kept out of `agent.py` on purpose. `run_agent.py` attaches the recorder to every agent session when it starts, so you can edit `agent.py` freely without breaking the recording.

## Troubleshooting

**The page won't load from a Windows browser while the code runs in WSL.** Start the UI with `python ui/server.py --host 0.0.0.0`.

**The face stays on "Waking up…" or the page says the agent hasn't joined.** Make sure `run_agent.py` is running in the other terminal and that both terminals use the same `.env`.

**The dashboard is empty.** Metrics are only saved when the agent was started with `run_agent.py`, not with `agent.py`.

**Port 8080 is already in use.** Pick another port: `python ui/server.py --port 9000`.

**Local mode: the first reply is very slow.** Ollama was still loading the LLM. The model server preloads it at startup and keeps it loaded, so this should only happen if Ollama restarted.

**Local mode: the call connects but there's no audio, or the connection keeps failing.** Check that `livekit-server` is running with `--bind 0.0.0.0`. On WSL, the Windows browser needs it to reach the server's media ports.

**Local mode: the model server logs "whisper on cuda failed".** Whisper fell back to the CPU. The NVIDIA libraries from `requirements-local.txt` are missing, or no GPU is visible. Run `nvidia-smi` to check that WSL can see your GPU.

## Resources

- **Building `agent.py`:** a step-by-step video walkthrough is on [YouTube](https://youtu.be/Axg9TNZ5038).
- **Voice library:** browse and preview TTS voices in the [LiveKit Cloud voice library](https://cloud.livekit.io/projects/p_3h6se1xi5s4/voices/library). The link opens this project's library, so you need access to the project. Otherwise, open **Voices** in your own project on LiveKit Cloud.
- **STT, LLM and TTS models:** see the [LiveKit Agents docs](https://docs.livekit.io/agents/) for the supported models and how to configure them.

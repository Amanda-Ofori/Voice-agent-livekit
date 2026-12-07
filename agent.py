import logging

from dotenv import load_dotenv
from livekit import agents
from livekit.agents import Agent, AgentServer, AgentSession, JobContext, room_io
from livekit.plugins import noise_cancellation, silero
# Import the multilingual turn detection model
from livekit.agents.inference import TurnDetector
from livekit.agents import llm, stt, tts, inference
from livekit.agents import AgentStateChangedEvent, MetricsCollectedEvent, metrics
import time

logger = logging.getLogger(__name__)




load_dotenv()

logger = logging.getLogger("agent-latency")


# Define your agent's behavior by extending the Agent class
class Assistant(Agent):
    def __init__(self) -> None:
        super().__init__(
            instructions="You are a professional, approachable, and helpful voice assistant for a Industrail Tank managemnt company. You communicates with clarity, confidence, and respect." \
            " Always remain calm, patient, safety-conscious, and solution-oriented, adapting your communication to the user's needs." \
            "Be concise, honest, and supportive, like a knowledgeable and trustworthy colleague.",  # System prompt for the LLM
        )


server = AgentServer()


# The entrypoint function runs when a participant joins the room
@server.rtc_session()
async def entrypoint(ctx: JobContext):
    # Configure the voice pipeline with STT, LLM, TTS, and VAD providers
    session = AgentSession(
         # STT with fallback: 
        stt=stt.FallbackAdapter(
            [
                inference.STT.from_model_string("assemblyai/universal-streaming:en"),
                inference.STT.from_model_string("deepgram/nova-3"),
            ]
        ),
         # LLM with fallback: OpenAI primary, Gemini backup
        llm=llm.FallbackAdapter(
            [
                inference.LLM(model="openai/gpt-4.1-mini"),
                inference.LLM(model="google/gemini-2.5-flash"),
            ]
        ),
        # TTS with fallback: Cartesia primary, Inworld backup
        tts=tts.FallbackAdapter(
            [
                inference.TTS.from_model_string("assemblyai/assemblyai-tts-1:32f5625f-8c49-56b8-9e27-747fc861db73"),
                inference.TTS.from_model_string("inworld/inworld-tts-1"),
            ]
        ),
        vad=silero.VAD.load(),                    # Voice activity detection
        turn_detection=TurnDetector(),       # Semantic turn detection
        preemptive_generation=True,
    )

    # Log per-turn latency locally (same numbers LiveKit Cloud shows in its dashboard)
    @session.on("conversation_item_added")
    def _log_latency(ev):
        item = ev.item
        m = getattr(item, "metrics", None)
        if not m:
            return
        ms = lambda k: f"{m[k] * 1000:.0f}ms" if k in m else "-"
        if item.role == "user":
            logger.info(
                "USER turn | stt transcription=%s  end_of_turn=%s",
                ms("transcription_delay"),
                ms("end_of_turn_delay"),
            )
        elif item.role == "assistant":
            total = sum(m.get(k, 0) for k in ("llm_node_ttft", "tts_node_ttfb"))
            logger.info(
                "AGENT turn | llm first token=%s  tts first audio=%s  llm+tts=%.0fms",
                ms("llm_node_ttft"),
                ms("tts_node_ttfb"),
                total * 1000,
            )
    # Aggregate data across all conversation turns
    usage_collector = metrics.UsageCollector()

    # Track End of Utterance timing (when turn detector decides user finished speaking)
    last_eou_metrics: metrics.EOUMetrics | None = None

    @session.on("metrics_collected")
    def _on_metrics_collected(ev: MetricsCollectedEvent):
        nonlocal last_eou_metrics
        # Capture EOU metrics for TTFA calculation
        if ev.metrics.type == "eou_metrics":
            last_eou_metrics = ev.metrics

        # Log each metric as it arrives and add to usage collector
        metrics.log_metrics(ev.metrics)
        usage_collector.collect(ev.metrics)


    async def log_usage():
        # Print per-session summary (tokens, audio duration, costs)
        summary = usage_collector.get_summary()
        logger.info("Usage summary: %s", summary)


    # Fire log_usage when worker shuts down
    ctx.add_shutdown_callback(log_usage)

    @session.on("agent_state_changed")
    def _on_agent_state_changed(ev: AgentStateChangedEvent):
        if ev.new_state == "speaking":
            if last_eou_metrics:
                # Calculate time since user finished speaking
                elapsed = time.time() - last_eou_metrics.timestamp
                logger.info(f"Time to first audio: {elapsed:.3f}s")



    # Start the session with noise cancellation enabled
    await session.start(
        agent=Assistant(),
        room=ctx.room,
        room_options=room_io.RoomOptions(
            audio_input=room_io.AudioInputOptions(
                noise_cancellation=noise_cancellation.BVC(),  # Background voice cancellation
            ),
        ),
    )


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    agents.cli.run_app(server)

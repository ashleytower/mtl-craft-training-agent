"""Exercise both Hermes reply paths and transcribe synthetic audio. Never sends a message."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

ROOT = Path.home() / ".hermes"
APP = ROOT / "hermes-agent"
PROFILE = ROOT / "profiles/beverage"


def runtime():
    key = hashlib.sha256(str(APP.resolve()).encode()).hexdigest()[:16]
    data = json.loads((ROOT / "installs" / key / "facts.json").read_text())
    return Path(data["packages"]["venv"]["environment"]) / "bin/python"


async def check():
    from gateway.config import Platform
    from gateway.platforms.base_auto_tts import synthesize_auto_tts
    from gateway.run_voice import GatewayVoiceMixin
    from hermes_cli.config import load_config
    from tools.transcription_tools import transcribe_audio
    from tools.tts_text_normalize import _strip_markdown_for_tts
    from tools.tts_tool import _load_tts_config

    cfg = load_config()
    assert cfg["voice"]["auto_tts"] and cfg["voice"]["auto_tts_mode"] == "voice_only"
    assert _load_tts_config()["provider"] == "brix_mac"
    assert cfg["stt"]["enabled"] and cfg["stt"]["provider"] == "brix_local"
    assert (Path.home()/".claude/skills/canadian-tax-agent/SKILL.md").is_file()
    source = SimpleNamespace(platform=Platform.TELEGRAM, profile="beverage", chat_id="synthetic")
    event = SimpleNamespace(source=source)

    def validate(path):
        codec = subprocess.check_output(["/opt/homebrew/bin/ffprobe", "-v", "error", "-select_streams",
            "a:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", str(path)], text=True)
        assert codec.strip() == "opus"

    async def capture(**kwargs):
        validate(kwargs["audio_path"])

    adapter = SimpleNamespace(platform=Platform.TELEGRAM, prepare_tts_text=_strip_markdown_for_tts,
                              name="synthetic", send_voice=AsyncMock(side_effect=capture))
    class Probe(GatewayVoiceMixin):
        def _delivery_adapter_for(self, source):
            return adapter

        def _get_guild_id(self, event):
            return None

        def _reply_anchor_for_event(self, event):
            return None

        def _thread_metadata_for_source(self, source, anchor):
            return {}

    with tempfile.TemporaryDirectory() as directory:
        for lang, phrase, expected in [
            ("en", "For twenty four servings use six cups of milk and three cups of oats.", ["milk","oats","24"]),
            ("fr", "Je veux vingt-quatre portions. Il faut deux tasses de lait et une tasse de farine pour huit portions.",
             ["lait","farine","24"]),
        ]:
            paths, _ = await synthesize_auto_tts(adapter, phrase, source,
                        lambda platform: str(Path(directory) / (lang + ".ogg")))
            assert len(paths) == 1, "Hermes did not synthesize the reply"
            validate(paths[0])
            result = transcribe_audio(paths[0], source="gateway")
            assert result["success"] and result["provider"] == "brix_local", "Local recognition failed"
            assert all(t in result["transcript"].casefold() for t in expected), "Unexpected synthetic transcript"
            print("PASS", lang, "voice note and transcription")
        await Probe()._send_voice_reply(event, "Sugar 50 g. Water 100 ml.")
        adapter.send_voice.assert_awaited_once()
        print("PASS streaming reply with simulated delivery")


if __name__ == "__main__":
    python = runtime()
    if Path(sys.executable) != python or os.getenv("HERMES_HOME") != str(PROFILE):
        os.execve(python, [str(python), str(Path(__file__).resolve())],
                  {**os.environ, "HERMES_HOME": str(PROFILE), "PYTHONPATH": str(APP)})
    asyncio.run(check())

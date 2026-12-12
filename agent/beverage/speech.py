"""Hermes command providers. Input and output are private, short-lived files."""
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

FFMPEG = "/opt/homebrew/bin/ffmpeg"


def listen(source, output):
    # Hermes' stock CLI passes --language en even on a French note. Whisper
    # detects language when the option is omitted. Keep model and audio local.
    model = Path.home() / ".cache/whisper/small.pt"
    if not model.is_file():
        raise RuntimeError("Multilingual Whisper model missing")
    with tempfile.TemporaryDirectory() as directory:
        subprocess.run(["/opt/homebrew/bin/whisper", str(source.resolve()), "--model", str(model),
                        "--output_format", "txt", "--output_dir", directory, "--fp16", "False",
                        "--threads", "4", "--verbose", "False", "--condition_on_previous_text", "False"],
                       check=True, timeout=165, stdout=subprocess.DEVNULL,
                       env={**os.environ, "PATH": "/opt/homebrew/bin:/usr/bin:/bin"})
        text = (Path(directory) / (source.stem + ".txt")).read_text().strip()
        if not text:
            raise ValueError("No intelligible speech")
        output.write_text(text)


def language(text):
    # Pass text on stdin only. User text never becomes JavaScript or shell code.
    code = """ObjC.import('Foundation')
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
    const text = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)
    $.NSLinguisticTagger.dominantLanguageForString(text).js"""
    result = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", code],
                            input=text, text=True, capture_output=True, timeout=5)
    return "fr" if result.stdout.strip() == "fr" else "en"


def spoken(text, lang):
    text = re.sub(r"\[([^\]]+)\]\(https?://[^)]+\)", r"\1", text)
    text = re.sub(r"https?://\S+|\[\[.*?\]\]", "", text, flags=re.S).replace("[", "").replace("]", "")
    fr = lang == "fr"
    names = {"g": "gramme" if fr else "gram", "gr": "gramme" if fr else "gram",
             "kg": "kilogramme" if fr else "kilogram", "ml": "millilitre",
             "l": "litre", "oz": "once" if fr else "ounce",
             "tsp": "cuillère à thé" if fr else "teaspoon",
             "tbsp": "cuillère à soupe" if fr else "tablespoon"}
    def unit(m):
        name = names[m[2].lower()]
        if float(m[1].replace(",", ".")) > 1:
            name = name.replace("cuillère ", "cuillères ") if " " in name else name + "s"
        return m[1] + " " + name

    text = re.sub(r"(?<![\d/])(\d+(?:[.,]\d+)?)\s*(gr|g|kg|ml|l|oz|tsp|tbsp)\b", unit, text, flags=re.I)
    def fraction(m):
        n, d = int(m[2]), int(m[3])
        if d not in (2, 3, 4, 5, 6, 8, 10, 12, 16) or n >= d:
            return m[0]
        words = ({2:"demi",3:"tiers",4:"quart"} if fr else {2:"half",3:"third",4:"quarter"})
        prefix = m[1] + (" et " if fr else " and ") if m[1] else ""
        if d not in words:
            return prefix + str(n) + (" sur " if fr else " over ") + str(d)
        word = words[d]
        if n > 1 and word != "tiers":
            word = "halves" if word == "half" else word + "s"
        return prefix + str(n) + " " + word
    text = re.sub(r"(?<![\d/])(?:(\d+) )?(\d+)/(\d+)(?![\d/])", fraction, text)
    text = text.replace("≈", "environ " if fr else "about ").strip()
    if not text:
        raise ValueError("No text to speak")
    return text


def speak(source, output):
    text = source.read_text()
    lang = language(text)
    with tempfile.TemporaryDirectory() as directory:
        audio = Path(directory) / "reply.aiff"
        subprocess.run(["/usr/bin/say", "-v", "Amélie" if lang == "fr" else "Samantha",
                        "-r", "165", "-o", str(audio)], input=spoken(text, lang),
                       text=True, check=True, timeout=25)
        subprocess.run([FFMPEG, "-nostdin", "-loglevel", "error", "-i", str(audio), "-ac", "1",
                        "-c:a", "libopus", "-b:a", "40k", "-f", "ogg", str(output)],
                       check=True, timeout=12)


if __name__ == "__main__":
    {"speak": speak, "listen": listen}[sys.argv[1]](Path(sys.argv[2]), Path(sys.argv[3]))

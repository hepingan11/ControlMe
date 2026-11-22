"""Verify the Mod command framing without launching Minecraft."""
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
sources = [ROOT / "minecraft-ai-mod/src/main/java/com/minecraffai/mod/MinecraftCommandText.java", ROOT / "tests/java/MinecraftCommandTextTest.java"]
with tempfile.TemporaryDirectory(prefix="minecraft-command-") as output:
    subprocess.run([shutil.which("javac") or "javac", "-encoding", "UTF-8", "-d", output, *map(str, sources)], check=True)
    subprocess.run([shutil.which("java") or "java", "-cp", output, "com.minecraffai.mod.MinecraftCommandTextTest"], check=True)

"""Verify the production Mod selection policy without launching Minecraft."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
JAVA_BIN = Path(r"C:\Users\Admin\AppData\Roaming\.minecraft\runtime\java-runtime-epsilon\bin")
SOURCES = [
    ROOT / "ControlMe-Mod/src/main/java/com/controlme/mod/MiningToolSelector.java",
    ROOT / "tests/java/MiningToolSelectorTest.java",
]

with tempfile.TemporaryDirectory(prefix="minecraft-mining-tools-") as output:
    subprocess.run([str(JAVA_BIN / "javac.exe"), "-encoding", "UTF-8", "-d", output, *map(str, SOURCES)], check=True)
    subprocess.run([str(JAVA_BIN / "java.exe"), "-cp", output, "com.controlme.mod.MiningToolSelectorTest"], check=True)

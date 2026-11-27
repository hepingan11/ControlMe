"""Exercise production Plasmo Voice transport with server/capture doubles, without broadcasting audio."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
JAVA_BIN = Path(r"C:\Users\Admin\AppData\Roaming\.minecraft\runtime\java-runtime-epsilon\bin")
SOURCES = [
    ROOT / "ControlMe-Mod/src/main/java/com/controlme/mod/PlasmoVoiceBridge.java",
    ROOT / "tests/java/PlasmoVoiceBridgeTest.java",
]
with tempfile.TemporaryDirectory(prefix="minecraft-voice-bridge-") as output:
    subprocess.run([str(JAVA_BIN / "javac.exe"), "-encoding", "UTF-8", "-d", output, *map(str, SOURCES)], check=True)
    subprocess.run([str(JAVA_BIN / "java.exe"), "-cp", output, "com.controlme.mod.PlasmoVoiceBridgeTest"], check=True)

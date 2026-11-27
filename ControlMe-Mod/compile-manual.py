import json
from pathlib import Path
import subprocess
from zipfile import ZipFile


PROJECT = Path(__file__).resolve().parent
GAME_ROOT = Path(r"G:\Game")
SOURCES = sorted(
    path
    for directory in ("main", "26.1-26.2", "26.2-26.3")
    for path in (PROJECT / "src" / directory / "java").rglob("*.java")
)
OUTPUT = PROJECT / "build-manual/classes"
ARGS = PROJECT / "build-manual/javac.args"
JAVAC = Path(r"C:\Users\Admin\AppData\Roaming\.minecraft\runtime\java-runtime-epsilon\bin\javac.exe")


def find_game_jar() -> Path:
    candidates = []
    for launcher_dir in GAME_ROOT.iterdir():
        versions = launcher_dir / ".minecraft" / "versions"
        if not versions.is_dir():
            continue
        candidates.extend(p for p in versions.glob("*/*.jar") if p.stat().st_size > 30_000_000)
    for candidate in candidates:
        with ZipFile(candidate) as archive:
            if "version.json" in archive.namelist() and json.loads(archive.read("version.json"))["name"] == "26.2":
                return candidate
    raise SystemExit("Minecraft 26.2 game jar was not found under G:\\Game")


def quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


game_jar = find_game_jar()
libraries = list((game_jar.parent.parent.parent / "libraries").rglob("*.jar"))
fabric_api = next(iter(sorted((game_jar.parent / "mods").glob("fabric-api-*.jar"))), None)
if fabric_api is None:
    raise SystemExit("Fabric API was not found in the Minecraft 26.2 mods directory")
with ZipFile(fabric_api) as archive:
    rendering_name = next((entry for entry in archive.namelist() if entry.startswith("META-INF/jars/fabric-rendering-v1-") and entry.endswith(".jar")), None)
    if rendering_name is None:
        raise SystemExit("The installed Fabric API does not contain fabric-rendering-v1")
    rendering_jar = Path(archive.extract(rendering_name, PROJECT / "build-manual" / "dependencies"))
classpath = ";".join(str(path) for path in [game_jar, rendering_jar, *libraries])
OUTPUT.mkdir(parents=True, exist_ok=True)
ARGS.parent.mkdir(parents=True, exist_ok=True)
ARGS.write_text(
    "-encoding\nUTF-8\n-cp\n"
    + quote(classpath)
    + "\n-d\n"
    + quote(str(OUTPUT))
    + "\n"
    + "\n".join(quote(str(source)) for source in SOURCES)
    + "\n",
    encoding="utf-8",
)
print(f"Compiling against {game_jar}")
subprocess.run([str(JAVAC), f"@{ARGS}"], check=True)

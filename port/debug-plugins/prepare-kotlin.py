"""Build a local fwcd 0.4.4 adapter with breakpoints armed before the VM resumes."""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REVISION = "6b78834eacd1e5b5834caef4dfede941e2997fab"


def build(source, adapter, output):
    jar = Path("lib/adapter-0.4.4.jar")
    if not (adapter / jar).is_file() or output.exists():
        raise SystemExit("Expected an unpacked 0.4.4 adapter and a new output directory.")
    with tempfile.TemporaryDirectory() as temp:
        classes = Path(temp) / "classes"
        files = []
        for name in ["jdi/event/VMEventBus", "adapter/KotlinDebugAdapter", "jdi/JDIDebuggee"]:
            path = "adapter/src/main/kotlin/org/javacs/ktda/" + name + ".kt"
            text = subprocess.check_output(["git", "-C", source, "show", REVISION + ":" + path], text=True)
            # Polling consumes VMStart and resumes the VM. Wait for both JDI and DAP listeners.
            text = text.replace("\n\t\tstartAsyncPoller()", "").replace("private fun startAsyncPoller()", "fun startAsyncPoller()")
            text = text.replace(").also(::setupDebuggeeListeners)", """)
        setupDebuggeeListeners(debuggee!!)
        (debuggee!!.eventBus as? org.javacs.ktda.jdi.event.VMEventBus)?.startAsyncPoller()""")
            # Register the nested class pattern instead of requesting the same class twice.
            text = text.replace("addClassFilter(className)", "addClassFilter(name)")
            file = Path(temp) / Path(path).name
            file.write_text(text)
            files.append(file)
        cp = os.pathsep.join(map(str, (adapter / "lib").glob("*.jar")))
        subprocess.run([os.getenv("KOTLINC", "kotlinc"), "-classpath", cp, "-jvm-target", "11",
                        "-d", classes, *files], check=True)
        shutil.copytree(adapter, output)
        subprocess.run(["jar", "uf", output / jar, "-C", classes, "org"], check=True)
        (output / "LICENSE").write_bytes(subprocess.check_output(["git", "-C", source, "show", REVISION + ":LICENSE"]))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: prepare-kotlin.py <kotlin-debug-adapter git checkout> <adapter> <output>")
    build(*map(Path, sys.argv[1:]))

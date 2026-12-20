"""Build optional, self-contained IsleCode debugger extensions with the standard library."""
import json
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
LANGUAGES = {
    "jvm": ("Java and Kotlin", "JVM", ["mainClass", "projectRoot", "vmArguments"]),
    "rust": ("Rust", "LLDB", ["cargoArgs", "compiler", "compilerArgs", "rustFormatters", "initCommands"]),
    "cpp": ("C++", "LLDB", ["compiler", "compilerArgs"]),
    "python": ("Python", "debugpy", ["python", "module", "justMyCode"]),
    "csharp": ("C#", "NetCoreDbg", ["project", "framework"]),
    "dart": ("Dart", "Dart SDK", ["toolArgs", "debugSdkLibraries"]),
}


def schema(key):
    if key in ("initCommands", "args") or key.endswith("Args"):
        return {"type": "array", "items": {"type": "string"}}
    if key in ("rustFormatters", "justMyCode", "debugSdkLibraries", "stopOnEntry"):
        return {"type": "boolean"}
    return {"type": "string"}


def manifest(language, title, engine, options):
    kind = "isle-" + language
    label = f"{title} ({engine})"
    command = kind + ".start"
    launch = {"name": "Debug " + title, "type": kind, "request": "launch"}
    keys = ["program", "cwd", "args", "adapterPath", *options]
    if language != "dart":
        keys.append("stopOnEntry")
    data = {
        "name": kind + "-debug", "publisher": "islecode", "version": "1.1.0" if language == "rust" else "1.0.0",
        "displayName": "IsleCode Debug for " + title,
        "description": "Launch and inspect " + title + " programs with " + engine + ".",
        "license": "LicenseRef-IsleCode-1.0", "engines": {"vscode": "^1.148.0"},
        "main": "./extension.js", "categories": ["Debuggers"],
        "activationEvents": ["onDebugResolve:" + kind, "onCommand:" + command],
        "capabilities": {"untrustedWorkspaces": {"supported": False}},
        "contributes": {
            "breakpoints": [{"language": language}],
            "commands": [{"command": command, "title": "Debug " + title, "icon": "$(debug-alt)",
                          "category": "IsleCode", "enablement": "isWorkspaceTrusted && editorLangId == " + language}],
            "menus": {"editor/title": [{"command": command, "group": "navigation@1",
                                       "when": "resourceLangId == " + language + " && !inDebugMode"}]},
            "debuggers": [{
                "type": kind, "label": label, "languages": [language],
                "initialConfigurations": [launch],
                "configurationSnippets": [{"label": "Debug " + title, "body": launch}],
                "configurationAttributes": {"launch": {"properties": {key: schema(key) for key in keys}}},
            }],
        },
    }

    if language == "jvm":
        data["extensionPack"] = ["redhat.java", "vscjava.vscode-java-debug", "fwcd.kotlin"]
        data["activationEvents"] += ["onLanguage:java", "onLanguage:kotlin"]
        data["displayName"] = "IsleCode Java and Kotlin"
        contributions = data["contributes"]
        languages = ["java", "kotlin"]
        contributions["breakpoints"] = [{"language": name} for name in languages]
        contributions["commands"][0].update(title="Debug JVM Main", enablement="isWorkspaceTrusted && editorLangId =~ /^(java|kotlin)$/")
        contributions["menus"]["editor/title"][0]["when"] = "resourceLangId =~ /^(java|kotlin)$/ && !inDebugMode"
        debugger = contributions["debuggers"][0]
        debugger["languages"] = languages
        engine = {"type": "string", "enum": ["java", "kotlin"]}
        debugger["configurationAttributes"] = {
            "launch": {"properties": {**{key: schema(key) for key in options},
                                      "engine": engine, "build": {"type": "boolean", "default": True}}},
            "attach": {"required": ["port"], "properties": {
                "engine": engine, "hostName": {"type": "string", "default": "localhost"},
                "port": {"type": "integer", "minimum": 1, "maximum": 65535},
                "projectRoot": {"type": "string"}, "timeout": {"type": "integer"},
            }},
        }
        debugger["configurationSnippets"].append({
            "label": "Attach to JVM", "body": {"name": "Attach to JVM", "type": kind,
                                                "request": "attach", "hostName": "localhost", "port": 5005},
        })
    return data


CONTENT_TYPES = """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="json" ContentType="application/json"/>
<Default Extension="js" ContentType="application/javascript"/>
<Default Extension="txt" ContentType="text/plain"/>
<Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>"""


def package(output, language, data):
    meta = f"""<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
<Metadata>
<Identity Language="en-US" Id="{data['name']}" Version="{data['version']}" Publisher="{data['publisher']}"/>
<DisplayName>{data['displayName']}</DisplayName><Description>{data['description']}</Description>
<Categories>Debuggers</Categories>
<Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="{data['engines']['vscode']}"/></Properties>
</Metadata>
<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
<Dependencies/><Assets>
<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
</Assets></PackageManifest>"""
    files = {
        "[Content_Types].xml": CONTENT_TYPES, "extension.vsixmanifest": meta,
        "extension/package.json": json.dumps(data, indent=2),
        "extension/extension.js": (HERE / "extension.js").read_bytes(),
        "extension/LICENSE.txt": (HERE.parents[1] / "LICENSE.txt").read_bytes(),
    }
    if language in ("rust", "cpp"):
        files["extension/native.js"] = (HERE / "native.js").read_bytes()
    if language in ("rust", "jvm"):
        files[f"extension/{language}.js"] = (HERE / f"{language}.js").read_bytes()
    path = output / f"{data['name']}-{data['version']}.vsix"
    with ZipFile(path, "w") as archive:
        for name, content in files.items():
            entry = ZipInfo(name)
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content, compress_type=ZIP_DEFLATED)
    print(path)


if __name__ == "__main__":
    output = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "dist"
    output.mkdir(parents=True, exist_ok=True)
    for language, settings in LANGUAGES.items():
        package(output, language, manifest(language, *settings))

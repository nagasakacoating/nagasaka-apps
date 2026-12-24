"""Package the Outline page, compiled application, and small version manifest."""
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

root = Path(__file__).resolve().parents[1]
revision = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{40}", revision):
    raise SystemExit("Expected a full Git commit SHA")

page = root / "outline.html"
source = page.read_text(encoding="utf-8")
worker = base64.b64encode((root / "outline-translation-worker.js").read_bytes()).decode("ascii")
for old, new in (
    ("const OUTLINE_BUILD='local';", f"const OUTLINE_BUILD='{revision}';"),
    ("const OUTLINE_WORKER_BASE64='';", f"const OUTLINE_WORKER_BASE64='{worker}';"),
):
    if source.count(old) != 1:
        raise SystemExit(f"Expected one release marker: {old}")
    source = source.replace(old, new)

babel_url = "https://unpkg.com/@babel/standalone@7.24.7/babel.min.js"
babel_sha256 = "d9e33722fdfba37e4e428aa72cb58da65f18358bfb229e136dfc1285e76b03ff"
babel_script = f'<script src="{babel_url}"></script>'
jsx_pattern = r'<script type="text/babel">\s*\n(.*?)^</script>'
matches = list(re.finditer(jsx_pattern, source, re.MULTILINE | re.DOTALL))
if len(matches) != 1 or source.count(babel_script) != 1:
    raise SystemExit("Expected one Outline JSX entry point and pinned Babel script")

def compile_outline(jsx):
    # Same browser transforms as the pinned Babel script; no inline source map.
    node = r"""
const fs=require('node:fs');
const babel=require(process.argv[1]);
const result=babel.transform(fs.readFileSync(0,'utf8'),{
  filename:'outline.jsx',
  presets:['react','env'],
  plugins:['transform-class-properties','transform-object-rest-spread','transform-flow-strip-types'],
  compact:true,comments:false,sourceMaps:false
});
process.stdout.write(result.code+'\n');
"""
    from_file = os.environ.get("OUTLINE_BABEL_FILE")
    if from_file:
        compiler = Path(from_file).read_bytes()
    else:
        with urlopen(babel_url, timeout=12) as reply:
            compiler = reply.read(4_000_000)
    if hashlib.sha256(compiler).hexdigest() != babel_sha256:
        raise SystemExit("Pinned Babel integrity check failed")
    with tempfile.TemporaryDirectory() as tmp:
        compiler_path = Path(tmp) / "babel.cjs"
        compiler_path.write_bytes(compiler)
        return subprocess.run(
            ["node", "-e", node, str(compiler_path)], input=jsx,
            capture_output=True, text=True, check=True,
        ).stdout

match = matches[0]
try:
    compiled = compile_outline(match.group(1))
except (URLError, TimeoutError) as error:
    # Preserve deployability if the compiler CDN is unavailable during a release.
    print(f"Outline compiler unavailable; keeping browser compilation for this release: {error}", file=sys.stderr)
else:
    (root / "outline-app.js").write_text(compiled, encoding="utf-8")
    # Older tabs look for the JSX tag before accepting a new version.
    marker = f'<script type="text/babel">\nconst OUTLINE_BUILD=\'{revision}\';\n</script>'
    entry = f'<script src="outline-app.js?v={revision}"></script>'
    source = source[:match.start()] + marker + "\n" + entry + source[match.end():]
    source = source.replace(babel_script, "")
    # Start downloading compiled code early while still running after its prerequisites.
    source = source.replace("<title>", f'<link rel="preload" as="script" href="outline-app.js?v={revision}">\n<title>', 1)
(root / "outline-version.json").write_text(json.dumps({"build": revision}, separators=(",", ":")) + "\n", encoding="utf-8")
page.write_text(source, encoding="utf-8")

"""Exit 0 when web/dist is missing or older than the web sources (start.cmd then rebuilds)."""

import sys
from pathlib import Path

web = Path(__file__).resolve().parent.parent / "web"
dist = web / "dist" / "index.html"
if not dist.exists():
    sys.exit(0)
built = dist.stat().st_mtime
sources = [p for p in (web / "src").rglob("*") if p.is_file()]
sources += [web / n for n in ("index.html", "presenter.html", "vite.config.ts", "package.json")]
sys.exit(0 if any(p.exists() and p.stat().st_mtime > built for p in sources) else 1)

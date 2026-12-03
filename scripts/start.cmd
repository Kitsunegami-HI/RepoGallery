@echo off
rem One-click start for the stage / personal machine: (re)builds the web app if needed, then serves
rem everything (page + API + WebSocket + assets) from the Python backend on :8770.
rem   audience screen : http://127.0.0.1:8770/?mode=presentation   (F11 for fullscreen)
rem   presenter console: http://127.0.0.1:8770/presenter.html       (same browser, laptop screen)
rem   exhibition mode : http://127.0.0.1:8770/
chcp 65001 >nul
cd /d "%~dp0.."
set PATH=%USERPROFILE%\.local\bin;C:\Program Files\nodejs;%PATH%
rem rebuild the page when web/src changed since the last build
uv run python scripts\needs_build.py
if %errorlevel%==0 (
  echo [RepoGallery] building the web app...
  pushd web
  call npm run build || (popd & echo build failed & pause & exit /b 1)
  popd
)
start "" "http://127.0.0.1:8770/?mode=presentation"
start "" "http://127.0.0.1:8770/presenter.html"
uv run python -m repogallery serve

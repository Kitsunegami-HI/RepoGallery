@echo off
rem Python backend (API + WebSocket + static). http://127.0.0.1:8770
chcp 65001 >nul
cd /d "%~dp0.."
set PATH=%USERPROFILE%\.local\bin;%PATH%
uv run python -m repogallery serve %*

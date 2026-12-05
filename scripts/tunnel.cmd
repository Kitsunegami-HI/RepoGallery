@echo off
rem Open the running gallery to your phone through a Cloudflare quick tunnel (run start.cmd first).
rem Prints the public URL of the presenter console + a QR code. Closing this window ends the access.
rem Needs cloudflared once:  winget install --id Cloudflare.cloudflared
chcp 65001 >nul
cd /d "%~dp0.."
set PATH=%USERPROFILE%\.local\bin;%PATH%
uv run --with segno python scripts\tunnel.py %*
pause

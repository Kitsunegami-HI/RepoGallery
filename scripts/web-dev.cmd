@echo off
rem Vite dev server with hot reload. http://localhost:5173 (proxies /api /ws /assets /media to :8770)
cd /d "%~dp0..\web"
set PATH=C:\Program Files\nodejs;%PATH%
npx vite --port 5173 --strictPort

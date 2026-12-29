@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org/ and run this again.
  pause
  exit /b 1
)

set "PORT=%~1"
if "%PORT%"=="" set "PORT=8080"

echo.
echo   RINGLET - a tiny offline open world
echo   http://localhost:%PORT%/
echo.
echo   Keep this window open while exploring. Press Ctrl+C to stop.
echo.

if not defined RINGLET_NO_OPEN (
  start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Milliseconds 900; Start-Process 'http://localhost:%PORT%/'"
)

node "%~dp0serve.mjs" %PORT%
if errorlevel 1 (
  echo.
  echo Could not start on port %PORT%. Try another one: start.bat 8081
  pause
)

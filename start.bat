@echo off
setlocal
cd /d "%~dp0"

echo ========================================
echo   WebAI2API One-Click Start
echo ========================================

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js not found. Please install Node.js 20 or later.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do echo Node version: %%v

if not exist "node_modules" (
    echo [SETUP] Installing dependencies for the first time...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed. Check your network or proxy settings.
        pause
        exit /b 1
    )
)

if not exist "webui\dist\index.html" (
    echo [BUILD] WebUI build not found, building...
    pushd webui
    if not exist "node_modules" call npm install
    call npm run build
    popd
)

if exist "data\camoufoxUserData\parent.lock" (
    echo [CLEAN] Removing stale browser lock file...
    del /f /q "data\camoufoxUserData\parent.lock" >nul 2>nul
)

echo [START] Starting WebAI2API, keep this window open...
echo.
call npm start

echo.
echo Service exited. Press any key to close this window.
pause >nul

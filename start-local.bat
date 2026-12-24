@echo off
setlocal
title e-Malkhana Local Launcher

set "APP_DIR=%~dp0"
set "PG_BIN=C:\Users\ERSS\AppData\Local\e-malkhana-pg\pgsql\bin\postgres.exe"
set "PG_DATA=C:\Users\ERSS\AppData\Local\e-malkhana-pg\data"
set "PG_PORT=5434"
set "APP_PORT=4000"

echo [e-Malkhana] Checking PostgreSQL on port %PG_PORT%...
netstat -ano | findstr ":%PG_PORT% " | findstr "LISTENING" >nul 2>&1
if errorlevel 1 (
  if not exist "%PG_BIN%" (
    echo [ERROR] postgres.exe not found at: %PG_BIN%
    pause
    exit /b 1
  )
  echo [e-Malkhana] Starting PostgreSQL ^(%PG_PORT%^)...
  start "e-Malkhana Postgres (%PG_PORT%)" /min "%PG_BIN%" -D "%PG_DATA%"
  call :wait_port %PG_PORT% 20
  if errorlevel 1 (
    echo [ERROR] PostgreSQL did not start on port %PG_PORT% in time.
    pause
    exit /b 1
  )
) else (
  echo [e-Malkhana] PostgreSQL is already running on port %PG_PORT%.
)

echo [e-Malkhana] Checking App Server on port %APP_PORT%...
netstat -ano | findstr ":%APP_PORT% " | findstr "LISTENING" >nul 2>&1
if errorlevel 1 (
  echo [e-Malkhana] Starting server on http://localhost:%APP_PORT% ...
  cd /d "%APP_DIR%"
  start "e-Malkhana Server (%APP_PORT%)" cmd /k "node server\server.js"
  call :wait_port %APP_PORT% 15
) else (
  echo [e-Malkhana] App server is already running on port %APP_PORT%.
)

echo.
echo [READY] App: http://localhost:%APP_PORT%/
echo [READY] API: http://localhost:%APP_PORT%/api/health
echo [READY] DB:  127.0.0.1:%PG_PORT%/e_malkhana
exit /b 0

:wait_port
set /a _tries=0
:_wait_loop
netstat -ano | findstr ":%~1 " | findstr "LISTENING" >nul 2>&1
if not errorlevel 1 exit /b 0
set /a _tries+=1
if %_tries% geq %~2 exit /b 1
timeout /t 1 /nobreak >nul
goto :_wait_loop

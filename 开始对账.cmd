@echo off
setlocal
set "OZON_NODE_EXE="
for %%I in (node.exe) do set "OZON_NODE_EXE=%%~$PATH:I"
if not defined OZON_NODE_EXE set "OZON_NODE_EXE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%OZON_NODE_EXE%" (
  echo Node.js 24 or newer is required.
  pause
  exit /b 1
)
"%OZON_NODE_EXE%" "%~dp0scripts\launch.mjs"
if errorlevel 1 pause

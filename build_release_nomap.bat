@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0build_release.ps1" -Mode Full -ExcludeBuiltinMaps
set "build_result=%errorlevel%"
if not "%~1"=="--no-pause" pause
exit /b %build_result%
@echo off
rem Refreshes the F1 data and pushes it, from a Windows scheduled task.
rem Kept as a .cmd file so the task needs no shell quoting.
setlocal
cd /d "%~dp0.."
"C:\Program Files\nodejs\node.exe" "scripts\refresh-and-push.mjs" >> "%~dp0..\.refresh.log" 2>&1
endlocal

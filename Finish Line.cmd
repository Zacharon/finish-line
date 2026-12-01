@echo off
rem Opens Finish Line in your browser. Starts the local server first if it is not already running.
node "%~dp0finishline.mjs" open
if errorlevel 1 pause

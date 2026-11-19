@echo off
rem Opens the "Prepare match videos" window. Videos dragged onto this file are added to its list.
rem Command line without the window:  python prepare.py "match1.mp4" "match2.mp4"
cd /d "%~dp0"
where pythonw >nul 2>nul && (
  start "" pythonw prepare_gui.py %*
) || (
  python prepare_gui.py %*
  if errorlevel 1 pause
)

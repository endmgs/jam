@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Ilk kurulum yapiliyor...
  python -m venv .venv || (echo Python bulunamadi. https://python.org adresinden kurun. & pause & exit /b 1)
  ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt
)
".venv\Scripts\python.exe" server.py %*
pause

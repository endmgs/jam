@echo off
rem Jam.exe ve dagitim zip'ini olusturur (dist\ klasorune)
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" python -m venv .venv
".venv\Scripts\python.exe" -m pip install -q -r requirements.txt pyinstaller || exit /b 1
".venv\Scripts\pyinstaller.exe" --noconfirm --onefile --console --name Jam ^
  --icon "%~dp0assets\jam.ico" --add-data "%~dp0public;public" ^
  --workpath build --specpath build --distpath dist --log-level WARN server.py || exit /b 1
powershell -NoProfile -Command "Remove-Item dist\Jam-Windows.zip -ErrorAction SilentlyContinue; Compress-Archive -Path dist\Jam.exe, assets\OKU-BENI.txt -DestinationPath dist\Jam-Windows.zip"
echo.
echo Hazir: dist\Jam.exe ve dist\Jam-Windows.zip

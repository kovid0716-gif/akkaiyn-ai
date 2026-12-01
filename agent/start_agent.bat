@echo off
chcp 65001 >nul
title AKKAIYN Agent
cd /d "%~dp0"
where py >nul 2>nul && (set PY=py -3) || (set PY=python)
if not exist venv\Scripts\python.exe (
  echo Первый запуск: создаю окружение и ставлю библиотеки, это 1-3 минуты...
  %PY% -m venv venv || (echo Не найден Python 3.10+. Установи его с python.org, отметив "Add python.exe to PATH". & pause & exit /b 1)
  venv\Scripts\python -m pip install --upgrade pip -q
  venv\Scripts\python -m pip install -r requirements.txt -q || (echo Не удалось установить библиотеки. Проверь интернет. & pause & exit /b 1)
)
venv\Scripts\python agent.py
pause

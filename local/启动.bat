@echo off
REM 本地 STL/OBJ 修复工具 —— Windows 一键启动
REM 双击这个文件即可，会自动打开浏览器
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>&1
if errorlevel 1 (
    echo.
    echo [错误] 没找到 Python。
    echo.
    echo 请先安装 Python 3.8 或更高版本：https://www.python.org/downloads/
    echo 安装时记得勾选 "Add Python to PATH"
    echo.
    pause
    exit /b 1
)

echo 启动本地修复工具...
python serve.py
pause

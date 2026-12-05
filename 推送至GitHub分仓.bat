@echo off
chcp 65001 >nul
cd /d "%~dp0"
set GIT_SSH_COMMAND=C:/Windows/System32/OpenSSH/ssh.exe
git push -u origin main
pause

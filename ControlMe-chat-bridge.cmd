@echo off
chcp 65001 >nul
node "%~dp0ControlMe-chat-bridge.mjs" %*

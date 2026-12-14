@echo off
title Bot-brug Crypto Cockpit
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is niet gevonden. Installeer de LTS-versie via https://nodejs.org en start opnieuw. & pause & exit /b 1)
if not exist ".env" (echo Er is nog geen .env-bestand. Kopieer .env.voorbeeld naar .env en vul je gegevens in. & pause & exit /b 1)
node bot-brug.mjs
pause

#!/bin/bash
# Постійний процес бота (launchd com.rentagent.bot, `schedule.sh bot install`). Лог — data/logs/bot.log (розмір обмежує сам
# бот); сюди, у bot.err.log, потрапляє лише те, з чим node впав.
cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ERR="data/logs/bot.err.log"
[ "$(stat -f %z "$ERR" 2>/dev/null || echo 0)" -gt 1048576 ] && : > "$ERR"
# exec: сигнал від launchd отримує сам node і встигає зняти lock
exec node --disable-warning=ExperimentalWarning --import tsx src/bot.ts

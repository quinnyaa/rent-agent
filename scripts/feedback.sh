#!/bin/bash
# Забрати натискання 👍/👎 і посилання на оголошення з Telegram, посилання перевірити (викликає плагін SwiftBar у фоні). Помилки — у data/logs/feedback.log.
set -u
cd "$(dirname "$0")/.." || exit 1
export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p data/logs
exec node --disable-warning=ExperimentalWarning --import tsx src/feedback-cli.ts --quiet >> data/logs/feedback.log 2>&1

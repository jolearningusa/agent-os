#!/usr/bin/env bash
# SessionStart hook: make llm-agents shared skills available to Claude Code.
# Initializes the llm-agents submodule when it is missing (the committed
# .claude/skills/<name> links point into it), then links any new shared skill.
# Never fails the session: a missing network or git only prints a note.
root="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$root" || exit 0
if [ ! -f llm-agents/shared/skills/README.md ]; then
  if ! git submodule update --init llm-agents >/dev/null 2>&1 </dev/null; then
    echo "llm-agents submodule could not be initialized; shared skills (.claude/skills links) are unavailable this session."
    exit 0
  fi
fi
python3 scripts/link_shared_skills.py </dev/null || true
exit 0

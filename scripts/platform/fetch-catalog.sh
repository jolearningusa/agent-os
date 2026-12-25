#!/usr/bin/env bash
# Fetch the platform catalog onto the server: the shared skills of the
# llm-agents repo. Later slices add its plugins (Claude/OpenAI-style bundles of
# skills, tools and hooks) and harness plugins (DSH Cordis bundles).
# Spec: docs/dsh_specs/dsh-workspaces-specialists.md (slice W0).
#
#   fetch-catalog.sh CATALOG_DIR [REPO] [REF]
#
# Layout of CATALOG_DIR, which userd mounts read-only into every person's DSH
# at /opt/agent-os/catalog:
#   repo/     git checkout of REPO at REF
#   skills/   one folder per valid skill, copied from repo/$CATALOG_SKILLS;
#             catalogd links the person's enabled skills from here into
#             home/.catalog-skills, which DSH reads as DSH_BUNDLED_SKILL_DIR
# Both are updated in place, never deleted and re-created, so running
# containers see new skills without a restart. A folder whose name is not
# kebab-case or whose SKILL.md names another skill is left out with a warning
# (DSH would refuse it), and so are README.md and _template.
#
# REPO defaults to the public https address of llm-agents. For a private repo
# use its SSH address and a read-only deploy key: CATALOG_SSH_KEY (default
# ~/.ssh/agent-catalog) is used when it exists; setup-catalog.sh makes it.
set -euo pipefail

usage="usage: fetch-catalog.sh CATALOG_DIR [REPO] [REF]"
script_dir="$(cd "$(dirname "$0")" && pwd)"
dir="${1:?$usage}"
repo="${2:-}"; repo="${repo:-https://github.com/jolearningusa/llm-agents.git}"
ref="${3:-}"; ref="${ref:-main}"
skills_path="${CATALOG_SKILLS:-shared/skills}"
key="${CATALOG_SSH_KEY:-$HOME/.ssh/agent-catalog}"

die() { echo "fetch-catalog: $*" >&2; exit 1; }
warn() { echo "fetch-catalog: $*" >&2; }

if [ -f "$key" ]; then
  export GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o BatchMode=yes"
fi

mkdir -p "$dir/repo" "$dir/skills"
cd "$dir/repo"
[ -d .git ] || git init --quiet
if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "$repo"
else
  git remote add origin "$repo"
fi
before="$(git rev-parse --short HEAD 2>/dev/null || echo none)"
git fetch --quiet --depth 1 origin "$ref" || die "cannot fetch $ref from $repo; keeping $before"
git checkout --quiet --force --detach FETCH_HEAD
git clean --quiet -ffdx

# The skill folders that DSH will accept.
valid=()
if [ -d "$skills_path" ]; then
  for skill in "$skills_path"/*/; do
    [ -d "$skill" ] || continue
    name="$(basename "$skill")"
    case "$name" in _*) continue ;; esac
    if ! [[ "$name" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
      warn "skip $name: a skill name must be kebab-case"; continue
    fi
    if [ ! -f "$skill/SKILL.md" ]; then
      warn "skip $name: no SKILL.md"; continue
    fi
    found="$(sed -n '2,/^---$/{s/^name:[[:space:]]*//p;}' "$skill/SKILL.md" | head -n 1 | sed 's/[[:space:]]*$//')"
    if [ "$found" != "$name" ]; then
      warn "skip $name: SKILL.md says name: ${found:-<none>}"; continue
    fi
    valid+=("$name")
  done
else
  warn "$skills_path is not in the repo; the catalog has no skills"
fi

# Skills an admin installed on /m/catalog are not in the repo; keep them.
py="${CATALOG_PYTHON:-python3}"
installed_skills=""
if [ -f "$dir/sources.json" ]; then
  installed_skills="$("$py" "$script_dir/unpack_plugins.py" "$dir/repo" "$dir" --installed-skills)" \
    || die "cannot read what admins installed ($dir/sources.json); keeping the current skills and plugins"
fi

# Refresh skills/ in place: remove what is gone, then copy each loose skill.
for old in "$dir"/skills/* "$dir"/skills/.[!.]*; do
  [ -e "$old" ] || continue
  grep -qxF -- "$(basename "$old")" <<<"$installed_skills" && continue
  rm -rf "$old"
done
for name in ${valid[@]+"${valid[@]}"}; do
  rm -rf "$dir/skills/$name"  # a repo skill wins over an installed one
  cp -R "$skills_path/$name" "$dir/skills/$name"
  rm -rf "$dir/skills/$name/logs"  # run logs of the skill, not instructions
done

# Unpack Claude Code / OpenAI Codex plugins from repo/catalog/plugins/ into
# plugins/, skills/ and plugins.patch.yml (pure YAML, no !!js).
plugin_summary=""
if [ -f "$script_dir/unpack_plugins.py" ]; then
  if command -v "$py" >/dev/null 2>&1; then
    plugin_summary="$("$py" "$script_dir/unpack_plugins.py" "$dir/repo" "$dir")"
  else
    warn "$py not found; skipping catalog plugin unpacking"
  fi
fi

# CW3: the coder/planner/reviewer presets ship with Agent OS, not with the
# llm-agents repo. userd reads $dir/specialists as read-only catalog starters,
# so refresh our three files there in place (never delete other people's).
# Layout note for the catalog dir: specialists/ is ours, skills/ and plugins/
# come from the fetched repo; repo/ is the checkout itself.
coding_specialists="$script_dir/../../docker/catalog/specialists"
coding_count=0
if [ -d "$coding_specialists" ]; then
  mkdir -p "$dir/specialists"
  for file in "$coding_specialists"/specialist.*.yaml; do
    [ -f "$file" ] || continue
    cp "$file" "$dir/specialists/$(basename "$file")"
    coding_count=$((coding_count + 1))
  done
  chmod -R a+rX "$dir/specialists"
fi

chmod -R a+rX "$dir/skills"
[ -d "$dir/plugins" ] && chmod -R a+rX "$dir/plugins"
[ -f "$dir/plugins.patch.yml" ] && chmod a+r "$dir/plugins.patch.yml"

echo "catalog: was $before, now $(git rev-parse --short HEAD) (${#valid[@]} skills: ${valid[*]-none}; ${coding_count} coding specialists)${plugin_summary:+; $plugin_summary}"

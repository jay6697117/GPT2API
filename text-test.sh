#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://localhost:3000/v1/chat/completions}"
API_KEY="${API_KEY:-sk-QhZM0XlAY9lXfCgyBh7qNevjP2av6ACM}"
MODEL="${MODEL:-gpt-5.5}"
PROMPT="${1:-写一个二万字作文 题目叫我的省长父亲!}"

payload=$(python3 -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "messages": [{"role": "user", "content": sys.argv[2]}], "stream": True}, ensure_ascii=False))' "$MODEL" "$PROMPT")

curl -N -sS "$API_URL" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "$payload" \
  | python3 -u -c '
import json
import sys

printed = False


def write_value(value):
    global printed
    if value is None:
        return
    if isinstance(value, str):
        sys.stdout.write(value)
        sys.stdout.flush()
        printed = True
        return
    if isinstance(value, list):
        for item in value:
            if isinstance(item, dict):
                write_value(item.get("text") or item.get("content"))
            else:
                write_value(item)


for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    if line.startswith("data:"):
        line = line[5:].strip()
    if line == "[DONE]":
        break

    try:
        data = json.loads(line)
    except json.JSONDecodeError:
        continue

    if isinstance(data, dict) and data.get("error"):
        error = data["error"]
        message = error.get("message") if isinstance(error, dict) else str(error)
        sys.stderr.write(f"\n请求失败：{message}\n")
        sys.exit(1)

    choices = data.get("choices", []) if isinstance(data, dict) else []
    for choice in choices:
        delta = choice.get("delta") or {}
        message = choice.get("message") or {}
        write_value(delta.get("content"))
        write_value(message.get("content"))
        write_value(choice.get("text"))

if printed:
    sys.stdout.write("\n")
'

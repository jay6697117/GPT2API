#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://localhost:3000/v1/images/generations}"
API_KEY="${API_KEY:-sk-QhZM0XlAY9lXfCgyBh7qNevjP2av6ACM}"
MODEL="${MODEL:-gpt-5.5}"
PROMPT="${1:-一只白色小猫坐在霓虹灯下，赛博朋克城市背景，电影感，高细节}"
OUT="${2:-generated-image.png}"
SIZE="${SIZE:-1024x1024}"
ACTION="${ACTION:-generate}"

payload=$(python3 -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "prompt": sys.argv[2], "size": sys.argv[3], "action": sys.argv[4], "response_format": "b64_json"}, ensure_ascii=False))' "$MODEL" "$PROMPT" "$SIZE" "$ACTION")

curl -sS "$API_URL" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d "$payload" \
  | python3 -u -c '
import base64
import json
import pathlib
import sys

out = pathlib.Path(sys.argv[1]).expanduser().resolve()
raw = sys.stdin.read()

try:
    data = json.loads(raw)
except json.JSONDecodeError:
    sys.stderr.write(f"响应不是合法 JSON:\n{raw}\n")
    sys.exit(1)

if isinstance(data, dict) and data.get("error"):
    error = data["error"]
    message = error.get("message") if isinstance(error, dict) else str(error)
    sys.stderr.write(f"图片生成失败：{message}\n")
    sys.exit(1)

images = data.get("data") if isinstance(data, dict) else None
if not images:
    sys.stderr.write(f"响应中没有图片数据：\n{json.dumps(data, ensure_ascii=False, indent=2)}\n")
    sys.exit(1)

first = images[0]
b64 = first.get("b64_json") if isinstance(first, dict) else None
if not b64:
    url = first.get("url") if isinstance(first, dict) else None
    url = url or ""
    sys.stderr.write(f"响应中没有 b64_json 图片数据。url={url}\n")
    sys.exit(1)

out.parent.mkdir(parents=True, exist_ok=True)
out.write_bytes(base64.b64decode(b64))
print(json.dumps({"saved": str(out), "bytes": out.stat().st_size}, ensure_ascii=False))
' "$OUT"

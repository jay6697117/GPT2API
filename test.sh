curl -N -sS http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-QhZM0XlAY9lXfCgyBh7qNevjP2av6ACM" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5.5",
    "messages": [
      {"role": "user", "content": "你是什么模型!"}
    ],
    "stream": true
  }'
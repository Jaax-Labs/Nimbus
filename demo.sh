#!/bin/bash
# Demo script — fire test requests at Nimbus to show routing logs
# Usage: start Nimbus in one terminal, run this in another: bash demo.sh

KEY="sk-fr-12fc6b3238df6175b72b9fe773225ee3"
URL="http://localhost:7766/v1/chat/completions"

echo ""
echo "☁️  Nimbus demo running — check the server logs!"
echo ""
sleep 2

# 1. Simple chat
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"chat","messages":[{"role":"user","content":"What is quantum computing in one sentence?"}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 2. Code generation
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Write a fizzbuzz function in Python"}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 3. Code with tools (like Cursor/Kilo Code sends)
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Read src/index.ts and fix the type error on line 42"}],"tools":[{"type":"function","function":{"name":"read_file","description":"Read a file","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}},{"type":"function","function":{"name":"write_file","description":"Write to a file","parameters":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}}}}}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 4. Complex reasoning
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"chat","messages":[{"role":"system","content":"You are a senior architect reviewing a complex distributed system."},{"role":"user","content":"We have a microservices architecture with 12 services communicating via gRPC. Service A calls B and C in parallel, B calls D sequentially, and C calls D and E. We are seeing cascading failures when D goes down. Design a resilience strategy using circuit breakers, bulkheads, and retry policies. Consider timeout propagation and partial degradation."}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 5. Quick triage
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"triage","messages":[{"role":"user","content":"Is this a bug report or a feature request: The app crashes when I click submit"}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 6. Another code task
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Refactor this Express.js route handler to use async/await instead of callbacks and add proper error handling"}],"stream":false}' \
  "$URL" > /dev/null
sleep 3

# 7. Multi-turn chat
curl -s -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"chat","messages":[{"role":"user","content":"Explain the CAP theorem"},{"role":"assistant","content":"The CAP theorem states that a distributed system can only guarantee two of three properties: Consistency, Availability, and Partition tolerance."},{"role":"user","content":"Which trade-off does DynamoDB make and why?"}],"stream":false}' \
  "$URL" > /dev/null

echo ""
echo "☁️  Demo complete!"
echo ""

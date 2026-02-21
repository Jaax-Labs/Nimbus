#!/bin/bash
#
# probe-limits.sh - Empirically measure API limits for free-tier LLM providers
#
# Usage: ./probe-limits.sh [provider] [model]
#   If no args, tests all provider/model combinations
#
# Reads API keys from: ~/.free-router/config.json
# Writes results to: ./probe-results.json (newline-delimited JSON)
#

set -eo pipefail

# ─── Configuration ─────────────────────────────────────────────────────────────
CONFIG_FILE="$HOME/.free-router/config.json"
RESULTS_FILE="./probe-results.json"
TEMP_DIR=$(mktemp -d)

# Provider list (explicit for safe iteration)
PROVIDERS="groq nim hf github sambanova mistral cerebras"

# Get endpoint for a provider
get_endpoint() {
  case "$1" in
    groq) echo "https://api.groq.com/openai/v1" ;;
    nim) echo "https://integrate.api.nvidia.com/v1" ;;
    hf) echo "https://router.huggingface.co/v1" ;;
    github) echo "https://models.inference.ai.azure.com" ;;
    sambanova) echo "https://api.sambanova.ai/v1" ;;
    mistral) echo "https://api.mistral.ai/v1" ;;
    cerebras) echo "https://api.cerebras.ai/v1" ;;
    *) echo "" ;;
  esac
}

# Get env key name for a provider
get_env_key() {
  case "$1" in
    groq) echo "FREE_GROQ_API_KEY" ;;
    nim) echo "FREE_NIM_API_KEY" ;;
    hf) echo "FREE_HF_API_KEY" ;;
    github) echo "FREE_GITHUB_API_KEY" ;;
    sambanova) echo "FREE_SAMBANOVA_API_KEY" ;;
    mistral) echo "FREE_MISTRAL_API_KEY" ;;
    cerebras) echo "FREE_CEREBRAS_API_KEY" ;;
    *) echo "" ;;
  esac
}

# Get models for a provider
get_models() {
  case "$1" in
    groq) echo "llama-3.1-8b-instant llama-4-scout-17b-16e-instruct llama-3.3-70b-versatile openai/gpt-oss-120b" ;;
    nim) echo "meta/llama-3.3-70b-instruct moonshotai/kimi-k2-instruct qwen/qwen3-235b-a22b" ;;
    hf) echo "meta-llama/Llama-3.1-8B-Instruct meta-llama/Llama-3.3-70B-Instruct Qwen/Qwen2.5-72B-Instruct" ;;
    github) echo "gpt-4.1-mini DeepSeek-V3" ;;
    sambanova) echo "DeepSeek-V3-0324 DeepSeek-V3.1 DeepSeek-V3.2" ;;
    mistral) echo "open-mistral-7b mistral-small-latest codestral-latest" ;;
    cerebras) echo "llama3.1-8b" ;;
    *) echo "" ;;
  esac
}

# ─── Helper Functions ──────────────────────────────────────────────────────────

log() {
  echo "[INFO] $*" >&2
}

error() {
  echo "[ERROR] $*" >&2
}

# Get API key for a provider from config file
get_api_key() {
  local provider="$1"
  local env_key
  env_key=$(get_env_key "$provider")

  if [[ -z "$env_key" ]]; then
    echo ""
    return
  fi

  if [[ ! -f "$CONFIG_FILE" ]]; then
    error "Config file not found: $CONFIG_FILE"
    echo ""
    return
  fi

  # Extract key from JSON config
  local key
  key=$(jq -r ".keys.\"$env_key\" // empty" "$CONFIG_FILE" 2>/dev/null)
  echo "$key"
}

# Generate filler text of approximately N tokens (1 token ≈ 4 chars for safety)
generate_filler() {
  local target_tokens="$1"
  # Use bc for float math, then truncate to integer
  local target_chars
  target_chars=$(echo "$target_tokens * 4 / 1" | bc)
  local phrase="the quick brown fox "
  local phrase_len=${#phrase}
  local repetitions=$((target_chars / phrase_len + 1))

  local filler=""
  for ((i=0; i<repetitions; i++)); do
    filler+="$phrase"
  done

  # Trim to exact char count
  echo "${filler:0:$target_chars}"
}

# Call provider API and return HTTP code + response body
# Returns: HTTP_CODE\nBODY
call_provider() {
  local endpoint="$1"
  local api_key="$2"
  local model="$3"
  local system_msg="$4"
  local user_msg="$5"
  local max_tokens="${6:-5}"
  local timeout="${7:-30}"
  
  local response
  local http_code
  
  # Build JSON payload
  local payload
  payload=$(jq -n \
    --arg model "$model" \
    --arg system "$system_msg" \
    --arg user "$user_msg" \
    --argjson max_tokens "$max_tokens" \
    '{
      model: $model,
      messages: [
        { role: "system", content: $system },
        { role: "user", content: $user }
      ],
      max_tokens: $max_tokens,
      stream: false
    }')
  
  # Make the request
  response=$(curl -s -w "\n%{http_code}" \
    -X POST \
    -H "Authorization: Bearer $api_key" \
    -H "Content-Type: application/json" \
    -H "User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" \
    --data "$payload" \
    --max-time "$timeout" \
    "$endpoint/chat/completions" 2>/dev/null) || {
    echo "000\n{\"error\": \"curl_failed\"}"
    return
  }
  
  echo "$response"
}

# Extract finish_reason from response
get_finish_reason() {
  local body="$1"
  echo "$body" | jq -r '.choices[0].finish_reason // "unknown"' 2>/dev/null || echo "unknown"
}

# Extract content from response
get_content() {
  local body="$1"
  echo "$body" | jq -r '.choices[0].message.content // ""' 2>/dev/null || echo ""
}

# Count approximate tokens in text (1 token ≈ 4 chars)
count_tokens() {
  local text="$1"
  local chars=${#text}
  echo "$((chars / 4))"
}

# ─── Test Functions ────────────────────────────────────────────────────────────

# Test 1: Context Window (binary search)
# Finds the largest input (in tokens) the API accepts without 4xx error
test_context_window() {
  local endpoint="$1"
  local api_key="$2"
  local model="$3"

  log "Testing context window for $model..."

  local lo=1000
  local hi=200000
  local system_msg="Respond with just the word OK."
  local max_tokens=5
  local last_error_msg=""

  while ((hi - lo > 500)); do
    local mid=$(( (lo + hi) / 2 ))
    local filler
    filler=$(generate_filler "$mid")

    local response
    response=$(call_provider "$endpoint" "$api_key" "$model" "$system_msg" "$filler" "$max_tokens" 60)

    local http_code
    http_code=$(echo "$response" | tail -n1)
    local body
    body=$(echo "$response" | sed '$d')

    if [[ "$http_code" == "200" ]]; then
      # Check if content is valid (not truncated silently)
      local content
      content=$(get_content "$body")
      if [[ -n "$content" ]]; then
        lo=$mid  # This size works
      else
        hi=$mid  # Silent truncation counts as failure
      fi
    elif [[ "$http_code" =~ ^4[0-9][0-9]$ ]]; then
      # Capture error message for debugging
      last_error_msg=$(echo "$body" | jq -r '.error.message // ""' 2>/dev/null)
      if [[ -n "$last_error_msg" ]]; then
        log "  Context error at $mid tokens: $last_error_msg"
      fi
      hi=$mid  # 4xx error - too big
    else
      # 5xx or other - treat as transient, retry with smaller
      hi=$mid
    fi

    log "  Context binary search: lo=$lo, hi=$hi, mid=$mid, http=$http_code"
  done

  echo "$lo"
}

# Test 2: Output Token Limit
# Finds the actual max tokens the model generates in one response
test_output_limit() {
  local endpoint="$1"
  local api_key="$2"
  local model="$3"
  
  log "Testing output limit for $model..."
  
  local system_msg="You are a counting machine. Count from 1 to 99999. Put each number on its own line. Start immediately, no preamble, no explanations."
  local user_msg="Count from 1 to 99999. One number per line. Start now."
  local max_tokens=32768
  
  local response
  response=$(call_provider "$endpoint" "$api_key" "$model" "$system_msg" "$user_msg" "$max_tokens" 120)
  
  local http_code
  http_code=$(echo "$response" | tail -n1)
  local body
  body=$(echo "$response" | sed '$d')
  
  if [[ "$http_code" != "200" ]]; then
    log "  Output test failed with HTTP $http_code"
    echo "0"
    return
  fi
  
  local content
  content=$(get_content "$body")
  local finish_reason
  finish_reason=$(get_finish_reason "$body")
  
  # Count tokens in response
  local output_tokens
  output_tokens=$(count_tokens "$content")
  
  log "  Output test: $output_tokens tokens, finish_reason=$finish_reason"
  
  echo "$output_tokens"
}

# Test 3: RPM (requests per minute) limit
# Finds the max sustainable requests/minute before 429s appear
test_rpm_limit() {
  local endpoint="$1"
  local api_key="$2"
  local model="$3"

  log "Testing RPM limit for $model..."

  local rates=(5 10 20 30 60)
  local last_clean_rate=0
  local rpm_ceiling="untested"
  local system_msg="Respond with OK."
  local user_msg="Test"

  for rate in "${rates[@]}"; do
    local interval
    interval=$(echo "scale=2; 60 / $rate" | bc)
    local success_count=0
    local rate_limit_count=0

    log "  Testing rate: $rate RPM (interval=${interval}s)"

    for ((i=0; i<rate; i++)); do
      local response
      response=$(call_provider "$endpoint" "$api_key" "$model" "$system_msg" "$user_msg" 5 30)

      local http_code
      http_code=$(echo "$response" | tail -n1)

      if [[ "$http_code" == "200" ]]; then
        ((success_count++))
      elif [[ "$http_code" == "429" ]]; then
        ((rate_limit_count++))
      fi

      # Sleep between requests (except after last one)
      if ((i < rate - 1)); then
        sleep "$interval"
      fi
    done

    # If >20% rate limited, this rate exceeds the ceiling
    local rate_limit_pct=$((rate_limit_count * 100 / rate))
    if ((rate_limit_pct > 20)); then
      log "  Rate $rate RPM exceeded limit (${rate_limit_count}/${rate} rate limited)"
      # RPM ceiling is the last clean rate
      if ((last_clean_rate > 0)); then
        rpm_ceiling=$last_clean_rate
      else
        rpm_ceiling="<$rate"
      fi
      break
    else
      last_clean_rate=$rate
      log "  Rate $rate RPM OK (${success_count}/${rate} successful)"
    fi

    # Wait between rate tests
    sleep 5
  done

  # If all rates passed, ceiling is 60+
  if [[ "$rpm_ceiling" == "untested" ]]; then
    rpm_ceiling="60+"
  fi

  echo "$rpm_ceiling"
}

# Test 4: TPM (tokens per minute) limit - simplified version
test_tpm_limit() {
  local endpoint="$1"
  local api_key="$2"
  local model="$3"

  log "Testing TPM limit for $model..."

  # Target TPM values to test
  local targets=(10000 50000 100000)
  local tpm_ceiling="100000+"
  local tpm_limit_type="untested"

  for target_tpm in "${targets[@]}"; do
    # Calculate how many requests needed (each ~500 tokens)
    local num_requests=$((target_tpm / 500))
    if ((num_requests < 1)); then
      num_requests=1
    fi
    if ((num_requests > 20)); then
      num_requests=20  # Cap to avoid excessive testing
    fi

    local interval
    interval=$(echo "scale=2; 60 / $num_requests" | bc)
    local success_count=0
    local rate_limit_count=0

    log "  Testing TPM: $target_tpm ($num_requests requests @ ~500 tokens each)"

    for ((i=0; i<num_requests; i++)); do
      local filler
      filler=$(generate_filler 500)

      local response
      response=$(call_provider "$endpoint" "$api_key" "$model" "OK" "$filler" 5 60)

      local http_code
      http_code=$(echo "$response" | tail -n1)
      local body
      body=$(echo "$response" | sed '$d')

      if [[ "$http_code" == "200" ]]; then
        ((success_count++))
      elif [[ "$http_code" == "429" ]]; then
        ((rate_limit_count++))
        # Check error body to distinguish TPM vs RPM limit
        local error_msg
        error_msg=$(echo "$body" | jq -r '.error.message // ""' 2>/dev/null)
        if echo "$error_msg" | grep -qi "token"; then
          tpm_limit_type="tokens"
        else
          tpm_limit_type="requests"
        fi
      fi

      if ((i < num_requests - 1)); then
        sleep "$interval"
      fi
    done

    local rate_limit_pct=$((rate_limit_count * 100 / num_requests))
    if ((rate_limit_pct > 20)); then
      log "  TPM $target_tpm exceeded limit (${rate_limit_count}/${num_requests} rate limited, type=$tpm_limit_type)"
      tpm_ceiling=$target_tpm
      break
    else
      tpm_ceiling=$target_tpm
      tpm_limit_type="unlimited"
      log "  TPM $target_tpm OK (${success_count}/${num_requests} successful)"
    fi

    sleep 5
  done

  # Return both ceiling and type (pipe-separated for parsing)
  echo "${tpm_ceiling}|${tpm_limit_type}"
}

# Write a single result to the results file
write_result() {
  local provider="$1"
  local model="$2"
  local context_window="$3"
  local max_output="$4"
  local rpm_ceiling="$5"
  local tpm_result="$6"

  # Parse TPM result (ceiling|type format)
  local tpm_ceiling tpm_limit_type
  tpm_ceiling=$(echo "$tpm_result" | cut -d'|' -f1)
  tpm_limit_type=$(echo "$tpm_result" | cut -d'|' -f2)

  local timestamp
  timestamp=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

  local result
  result=$(jq -n \
    --arg provider "$provider" \
    --arg model "$model" \
    --argjson context "$context_window" \
    --argjson output "$max_output" \
    --arg rpm "$rpm_ceiling" \
    --arg tpm "$tpm_ceiling" \
    --arg tpm_type "$tpm_limit_type" \
    --arg tested_at "$timestamp" \
    '{
      provider: $provider,
      model: $model,
      context_window_actual: $context,
      max_output_tokens: $output,
      rpm_ceiling: $rpm,
      tpm_ceiling: $tpm,
      tpm_limit_type: $tpm_type,
      tested_at: $tested_at
    }')

  # Append to results file (newline-delimited JSON)
  echo "$result" >> "$RESULTS_FILE"

  log "Result written: $provider/$model"
}

# Test a single provider/model combination
test_provider_model() {
  local provider="$1"
  local model="$2"

  local endpoint
  endpoint=$(get_endpoint "$provider")
  local api_key
  api_key=$(get_api_key "$provider")

  if [[ -z "$endpoint" ]]; then
    error "Unknown provider: $provider"
    return 1
  fi

  if [[ -z "$api_key" ]]; then
    log "Skipping $provider/$model - API key not found in config"
    return 0
  fi

  # Check if already tested (resumability)
  if [[ -f "$RESULTS_FILE" ]] && jq -e --arg p "$provider" --arg m "$model" \
    'select(.provider==$p and .model==$m)' "$RESULTS_FILE" > /dev/null 2>&1; then
    log "Skipping $provider/$model - already tested"
    return 0
  fi

  log "========================================="
  log "Testing: $provider / $model"
  log "Endpoint: $endpoint"
  log "========================================="

  # Test 1: Context Window (most expensive, do first)
  local context_window
  context_window=$(test_context_window "$endpoint" "$api_key" "$model")
  log "Context window result: $context_window tokens"

  # Test 2: Output Limit
  local max_output
  max_output=$(test_output_limit "$endpoint" "$api_key" "$model")
  log "Max output result: $max_output tokens"

  # Test 3: RPM Limit
  local rpm_ceiling
  rpm_ceiling=$(test_rpm_limit "$endpoint" "$api_key" "$model")
  log "RPM ceiling result: $rpm_ceiling"

  # Test 4: TPM Limit
  local tpm_result
  tpm_result=$(test_tpm_limit "$endpoint" "$api_key" "$model")
  log "TPM ceiling result: $tpm_result"

  # Write result
  write_result "$provider" "$model" "$context_window" "$max_output" "$rpm_ceiling" "$tpm_result"
  
  # Sleep between providers to avoid cross-provider interference
  sleep 5
}

# ─── Main ──────────────────────────────────────────────────────────────────────

main() {
  log "Nimbus API Limit Probe Script"
  log "=============================="
  log "Config file: $CONFIG_FILE"
  log "Results file: $RESULTS_FILE"
  log ""
  
  # Check dependencies
  if ! command -v jq &> /dev/null; then
    error "jq is required but not installed"
    exit 1
  fi
  
  if ! command -v bc &> /dev/null; then
    error "bc is required but not installed"
    exit 1
  fi
  
  if [[ ! -f "$CONFIG_FILE" ]]; then
    error "Config file not found: $CONFIG_FILE"
    error "Please run 'free-router setup' first or create the config manually"
    exit 1
  fi
  
  # Initialize results file if it doesn't exist
  if [[ ! -f "$RESULTS_FILE" ]]; then
    touch "$RESULTS_FILE"
    log "Created new results file: $RESULTS_FILE"
  fi
  
  # If specific provider/model provided, test only that
  if [[ $# -ge 2 ]]; then
    local provider="$1"
    local model="$2"
    test_provider_model "$provider" "$model"
    exit 0
  elif [[ $# -eq 1 ]]; then
    # Test all models for a specific provider
    local provider="$1"
    local models
    models=$(get_models "$provider")

    if [[ -z "$models" ]]; then
      error "Unknown provider: $provider or no models defined"
      exit 1
    fi

    for model in $models; do
      test_provider_model "$provider" "$model"
    done
    exit 0
  fi

  # Test all provider/model combinations
  log "Testing all provider/model combinations..."
  log ""

  for provider in $PROVIDERS; do
    local models
    models=$(get_models "$provider")

    if [[ -z "$models" ]]; then
      error "No models defined for provider: $provider"
      continue
    fi

    for model in $models; do
      test_provider_model "$provider" "$model"
    done
  done

  # Print summary table
  print_summary

  log "All tests completed!"
  log "Results written to: $RESULTS_FILE"
  log ""
  log "To view results as JSON:"
  log "  cat $RESULTS_FILE | jq ."
}

# Cleanup on exit
cleanup() {
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

# Print markdown summary table
print_summary() {
  if [[ ! -f "$RESULTS_FILE" ]] || [[ ! -s "$RESULTS_FILE" ]]; then
    return
  fi

  log ""
  log "=============================================="
  log "SUMMARY: API Limits by Provider/Model"
  log "=============================================="
  log ""
  log "| Provider   | Model                              | Context  | Max Out | RPM   | TPM      |"
  log "|------------|------------------------------------|----------|---------|-------|----------|"

  while IFS= read -r line; do
    local provider model context output rpm tpm
    provider=$(echo "$line" | jq -r '.provider // "unknown"')
    model=$(echo "$line" | jq -r '.model // "unknown"')
    context=$(echo "$line" | jq -r '.context_window_actual // "N/A"')
    output=$(echo "$line" | jq -r '.max_output_tokens // "N/A"')
    rpm=$(echo "$line" | jq -r '.rpm_ceiling // "N/A"')
    tpm=$(echo "$line" | jq -r '.tpm_ceiling // "N/A"')

    # Truncate long model names
    if [[ ${#model} -gt 34 ]]; then
      model="${model:0:31}..."
    fi

    log "| $provider | $model | $context | $output | $rpm | $tpm |"
  done < "$RESULTS_FILE"

  log ""
  log "=============================================="
  log ""
}

# Run main
main "$@"

use reqwest::{header, Client};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use tracing::info;

const REQUEST_TIMEOUT_DURATION: Duration = Duration::from_secs(300);

// Generic structure for OpenAI-compatible API chat messages
#[derive(Debug, Serialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

// Generic structure for OpenAI-compatible API chat requests
#[derive(Debug, Serialize)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f32>,
}

// Generic structure for OpenAI-compatible API chat responses
#[derive(Deserialize, Debug)]
pub struct ChatResponse {
    pub choices: Vec<Choice>,
}

#[derive(Deserialize, Debug)]
pub struct Choice {
    pub message: MessageContent,
}

#[derive(Deserialize, Debug)]
pub struct MessageContent {
    pub content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeOutputLimits {
    default_tokens: u32,
    fallback_limit: u32,
    application_limit: u32,
    models: Vec<ClaudeModelLimit>,
}

#[derive(Deserialize)]
struct ClaudeModelLimit {
    prefix: String,
    limit: u32,
}

// One versioned catalog serves the settings UI and request validation. Limits
// are conservative application budgets, not the model's advertised maximum.
static CLAUDE_OUTPUT_LIMITS: std::sync::LazyLock<ClaudeOutputLimits> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../src/lib/claude-output-limits.json"))
        .expect("bundled Claude output limits must be valid")
});

pub fn claude_max_tokens(model_name: &str, configured: Option<i64>) -> Result<u32, String> {
    let limits = &*CLAUDE_OUTPUT_LIMITS;
    let model = model_name.to_lowercase();
    let maximum = limits.application_limit.min(limits.models.iter().find(|entry| {
        model == entry.prefix || model.starts_with(&format!("{}{}", entry.prefix,
            if entry.prefix.ends_with('-') { "" } else { "-" }))
    }).map(|entry| entry.limit).unwrap_or(limits.fallback_limit));
    match configured {
        None => Ok(limits.default_tokens.min(maximum)),
        Some(value) if value > 0 && value <= i64::from(maximum) => Ok(value as u32),
        Some(_) => Err(format!("Maximum Claude summary length must be between 1 and {maximum} tokens for {model_name}, or left empty.")),
    }
}

// Claude-specific request structure
#[derive(Debug, Serialize)]
pub struct ClaudeRequest {
    pub model: String,
    pub max_tokens: u32,
    pub system: String,
    pub messages: Vec<ChatMessage>,
}

// Claude-specific response structure
#[derive(Deserialize, Debug)]
pub struct ClaudeChatResponse {
    pub content: Vec<ClaudeChatContent>,
    pub stop_reason: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClaudeChatContent {
    Text { text: String },
    #[serde(other)]
    Other,
}

impl ClaudeChatResponse {
    fn complete_text(self) -> Result<String, String> {
        match self.stop_reason.as_deref() {
            Some("end_turn" | "stop_sequence") => {},
            Some("max_tokens") => return Err("Claude reached the output limit before completing the summary. Increase Maximum summary length in Model Settings or request a shorter summary, then retry. The incomplete result was not saved.".into()),
            Some(reason) => return Err(format!("Claude did not complete the response (stop reason: {reason}). Please retry.")),
            None => return Err("Claude response did not include a completion reason; incomplete output was not accepted.".into()),
        }
        let text = self.content.into_iter().filter_map(|block| match block {
            ClaudeChatContent::Text { text } => Some(text),
            ClaudeChatContent::Other => None,
        }).collect::<Vec<_>>().join("\n");
        let text = text.trim();
        if text.is_empty() { return Err("No text in Claude response".into()); }
        Ok(text.to_string())
    }
}

/// LLM Provider enumeration for multi-provider support
#[derive(Debug, Clone, PartialEq)]
pub enum LLMProvider {
    OpenAI,
    Claude,
    Groq,
    Ollama,
    OpenRouter,
    BuiltInAI,
    ClaudeCli,
    CustomOpenAI,
}

impl LLMProvider {
    /// Parse provider from string (case-insensitive)
    pub fn from_str(s: &str) -> Result<Self, String> {
        match s.to_lowercase().as_str() {
            "openai" => Ok(Self::OpenAI),
            "claude" => Ok(Self::Claude),
            "claude-cli" | "claude-code" => Ok(Self::ClaudeCli),
            "groq" => Ok(Self::Groq),
            "ollama" => Ok(Self::Ollama),
            "openrouter" => Ok(Self::OpenRouter),
            "builtin-ai" | "local-llama" | "localllama" => Ok(Self::BuiltInAI),
            "custom-openai" => Ok(Self::CustomOpenAI),
            _ => Err(format!("Unsupported LLM provider: {}", s)),
        }
    }
}

/// Generates a summary using the specified LLM provider
///
/// # Arguments
/// * `client` - Reqwest HTTP client (reused for performance)
/// * `provider` - The LLM provider to use
/// * `model_name` - The specific model to use (e.g., "gpt-4", "claude-3-opus")
/// * `api_key` - API key for the provider (not needed for Ollama)
/// * `system_prompt` - System instructions for the LLM
/// * `user_prompt` - User query/content to process
/// * `ollama_endpoint` - Optional custom Ollama endpoint (defaults to localhost:11434)
/// * `custom_openai_endpoint` - Optional custom OpenAI-compatible endpoint
/// * `max_tokens` - Optional output-token cap (Claude and CustomOpenAI; other
///   OpenAI-compatible providers keep their own defaults)
/// * `temperature` - Optional temperature (for CustomOpenAI provider)
/// * `top_p` - Optional top_p (for CustomOpenAI provider)
/// * `app_data_dir` - Optional app data directory (for BuiltInAI provider)
/// * `claude_cli_path` - Optional explicit `claude` executable path (for ClaudeCli provider)
/// * `cancellation_token` - Optional token to cancel the request
///
/// # Returns
/// The generated summary text or an error message
pub async fn generate_summary(
    client: &Client,
    provider: &LLMProvider,
    model_name: &str,
    api_key: &str,
    system_prompt: &str,
    user_prompt: &str,
    ollama_endpoint: Option<&str>,
    custom_openai_endpoint: Option<&str>,
    max_tokens: Option<u32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
    app_data_dir: Option<&PathBuf>,
    claude_cli_path: Option<&str>,
    cancellation_token: Option<&CancellationToken>,
) -> Result<String, String> {
    // Check if cancelled before starting
    if let Some(token) = cancellation_token {
        if token.is_cancelled() {
            return Err("Summary generation was cancelled".to_string());
        }
    }

    // Handle ClaudeCli separately (shells out to the user's `claude` CLI, no HTTP API)
    if provider == &LLMProvider::ClaudeCli {
        return crate::claude_cli::generate(
            claude_cli_path,
            model_name,
            system_prompt,
            user_prompt,
            cancellation_token,
        )
        .await;
    }

    // Handle BuiltInAI provider separately (uses local sidecar, no HTTP API)
    if provider == &LLMProvider::BuiltInAI {
        let app_data_dir = app_data_dir
            .ok_or_else(|| "app_data_dir is required for BuiltInAI provider".to_string())?;

        return crate::summary::summary_engine::generate_with_builtin(
            app_data_dir,
            model_name,
            system_prompt,
            user_prompt,
            cancellation_token,
        )
        .await
        .map_err(|e| e.to_string());
    }

    let (api_url, mut headers) = match provider {
        LLMProvider::OpenAI => (
            "https://api.openai.com/v1/chat/completions".to_string(),
            header::HeaderMap::new(),
        ),
        LLMProvider::Groq => (
            "https://api.groq.com/openai/v1/chat/completions".to_string(),
            header::HeaderMap::new(),
        ),
        LLMProvider::OpenRouter => (
            "https://openrouter.ai/api/v1/chat/completions".to_string(),
            header::HeaderMap::new(),
        ),
        LLMProvider::Ollama => {
            let host = ollama_endpoint
                .map(|s| s.to_string())
                .unwrap_or_else(|| "http://localhost:11434".to_string());
            (
                format!("{}/v1/chat/completions", host),
                header::HeaderMap::new(),
            )
        }
        LLMProvider::CustomOpenAI => {
            let endpoint = custom_openai_endpoint
                .ok_or_else(|| "Custom OpenAI endpoint not configured".to_string())?;
            (
                format!("{}/chat/completions", endpoint.trim_end_matches('/')),
                header::HeaderMap::new(),
            )
        }
        LLMProvider::Claude => {
            let mut header_map = header::HeaderMap::new();
            header_map.insert(
                "x-api-key",
                api_key
                    .parse()
                    .map_err(|_| "Invalid API key format".to_string())?,
            );
            header_map.insert(
                "anthropic-version",
                "2023-06-01"
                    .parse()
                    .map_err(|_| "Invalid anthropic version".to_string())?,
            );
            ("https://api.anthropic.com/v1/messages".to_string(), header_map)
        }
        LLMProvider::BuiltInAI => {
            // This case is handled earlier with early returns
            unreachable!("BuiltInAI is handled before this match statement")
        }
        LLMProvider::ClaudeCli => {
            // This case is handled earlier with early returns
            unreachable!("ClaudeCli is handled before this match statement")
        }
    };

    // Add authorization header for non-Claude providers
    if provider != &LLMProvider::Claude {
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {}", api_key)
                .parse()
                .map_err(|_| "Invalid authorization header".to_string())?,
        );
    }
    headers.insert(
        header::CONTENT_TYPE,
        "application/json"
            .parse()
            .map_err(|_| "Invalid content type".to_string())?,
    );

    // Build request body based on provider
    let request_body = if provider != &LLMProvider::Claude {
        // For CustomOpenAI, apply optional parameters if provided
        let (max_tokens_val, temperature_val, top_p_val) = if provider == &LLMProvider::CustomOpenAI {
            (max_tokens, temperature, top_p)
        } else {
            (None, None, None)
        };

        serde_json::json!(ChatRequest {
            model: model_name.to_string(),
            messages: vec![
                ChatMessage {
                    role: "system".to_string(),
                    content: system_prompt.to_string(),
                },
                ChatMessage {
                    role: "user".to_string(),
                    content: user_prompt.to_string(),
                }
            ],
            max_tokens: max_tokens_val,
            temperature: temperature_val,
            top_p: top_p_val,
        })
    } else {
        serde_json::json!(ClaudeRequest {
            system: system_prompt.to_string(),
            model: model_name.to_string(),
            max_tokens: claude_max_tokens(model_name, max_tokens.map(i64::from))?,
            messages: vec![ChatMessage {
                role: "user".to_string(),
                content: user_prompt.to_string(),
            }]
        })
    };

    info!("🐞 LLM Request to {}: model={}", provider_name(provider), model_name);

    let request = client.post(api_url).headers(headers).json(&request_body);
    send_summary_request(
        request,
        provider,
        cancellation_token,
        REQUEST_TIMEOUT_DURATION,
    )
    .await
}

async fn send_summary_request(
    request: reqwest::RequestBuilder,
    provider: &LLMProvider,
    cancellation_token: Option<&CancellationToken>,
    timeout: Duration,
) -> Result<String, String> {
    // Reqwest's single request deadline also covers reading the response body.
    let timeout_message = || format!("LLM request timed out after {} seconds", timeout.as_secs());
    let http_error = |context: &str, error: reqwest::Error| {
        if error.is_timeout() {
            timeout_message()
        } else {
            format!("{context}: {error}")
        }
    };
    let request_future = request.timeout(timeout).send();

    // Use tokio::select to race between cancellation and request completion
    let response = if let Some(token) = cancellation_token {
        tokio::select! {
            result = request_future => result,
            _ = token.cancelled() => {
                return Err("Summary generation was cancelled".to_string());
            }
        }
    } else {
        request_future.await
    }
    .map_err(|e| http_error("Failed to send request to LLM", e))?;

    if !response.status().is_success() {
        let error_body = match response.text().await {
            Ok(body) => body,
            Err(e) if e.is_timeout() => return Err(timeout_message()),
            Err(_) => "Unknown error".to_string(),
        };
        return Err(format!("LLM API request failed: {}", error_body));
    }

    // Parse response based on provider
    if provider == &LLMProvider::Claude {
        let body = response.json::<ClaudeChatResponse>();
        let chat_response = if let Some(token) = cancellation_token {
            tokio::select! {
                biased;
                _ = token.cancelled() => return Err("Summary generation was cancelled".into()),
                result = body => result,
            }
        } else {
            body.await
        }
        .map_err(|e| http_error("Failed to parse LLM response", e))?;

        info!("🐞 LLM Response received from Claude");

        chat_response.complete_text()
    } else {
        let chat_response = response
            .json::<ChatResponse>()
            .await
            .map_err(|e| http_error("Failed to parse LLM response", e))?;

        info!("🐞 LLM Response received from {}", provider_name(provider));

        let content = chat_response
            .choices
            .get(0)
            .ok_or("No content in LLM response")?
            .message
            .content
            .trim();
        Ok(content.to_string())
    }
}

/// Helper function to get provider name for logging
fn provider_name(provider: &LLMProvider) -> &str {
    match provider {
        LLMProvider::OpenAI => "OpenAI",
        LLMProvider::Claude => "Claude",
        LLMProvider::ClaudeCli => "Claude Code CLI",
        LLMProvider::Groq => "Groq",
        LLMProvider::Ollama => "Ollama",
        LLMProvider::BuiltInAI => "Built-in AI",
        LLMProvider::OpenRouter => "OpenRouter",
        LLMProvider::CustomOpenAI => "Custom OpenAI",
    }
}

#[cfg(test)]
mod http_tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    enum Cancellation {
        Disabled,
        Enabled,
        CancelAfterWrite,
    }
    use Cancellation::*;

    // Hold the socket open after the supplied bytes so a partial response
    // exercises reqwest's deadline rather than an unexpected EOF.
    async fn failure(reply: &str, provider: LLMProvider, cancellation: Cancellation) -> String {
        let token = match cancellation {
            Disabled => None,
            Enabled | CancelAfterWrite => Some(CancellationToken::new()),
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let request = client.post(format!("http://{}", listener.local_addr().unwrap()));
        let server = async {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut line = String::new();
            loop {
                line.clear();
                assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            socket.write_all(reply.as_bytes()).await.unwrap();
            if matches!(cancellation, CancelAfterWrite) {
                // Give the client time to process any headers before cancellation.
                tokio::time::sleep(Duration::from_millis(50)).await;
                token.as_ref().unwrap().cancel();
            }
            std::future::pending::<()>().await;
        };
        tokio::select! {
            _ = server => unreachable!(),
            result = send_summary_request(request, &provider, token.as_ref(), Duration::from_secs(2)) =>
                result.unwrap_err(),
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("request exceeded test deadline"),
        }
    }

    #[tokio::test]
    async fn reports_request_deadline_before_headers_and_during_body_reads() {
        let partial = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{";
        let error = "HTTP/1.1 500 Error\r\nContent-Length: 100\r\n\r\nx";
        let (plain, cancellable, json, claude, api) = tokio::join!(
            failure("", LLMProvider::OpenAI, Disabled),
            failure("", LLMProvider::OpenAI, Enabled),
            failure(partial, LLMProvider::CustomOpenAI, Disabled),
            failure(partial, LLMProvider::Claude, Enabled),
            failure(error, LLMProvider::OpenAI, Enabled),
        );
        for message in [plain, cancellable, json, claude, api] {
            assert_eq!(message, "LLM request timed out after 2 seconds");
        }
    }

    #[tokio::test]
    async fn keeps_cancellation_and_provider_errors_distinct_from_deadlines() {
        let partial = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{";
        assert_eq!(
            failure("", LLMProvider::OpenAI, CancelAfterWrite).await,
            "Summary generation was cancelled"
        );
        assert_eq!(
            failure(partial, LLMProvider::Claude, CancelAfterWrite).await,
            "Summary generation was cancelled"
        );

        let gateway = "HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 7\r\n\r\ngateway";
        assert_eq!(
            failure(gateway, LLMProvider::OpenAI, Disabled).await,
            "LLM API request failed: gateway"
        );
        let broken = "HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\nxyz\r\n";
        assert_eq!(
            failure(broken, LLMProvider::OpenAI, Disabled).await,
            "LLM API request failed: Unknown error"
        );
        let invalid = "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n{";
        assert!(failure(invalid, LLMProvider::OpenAI, Disabled)
            .await
            .starts_with("Failed to parse LLM response:"));
        assert!(failure("not HTTP\r\n\r\n", LLMProvider::OpenAI, Disabled)
            .await
            .starts_with("Failed to send request to LLM:"));
    }
}

#[cfg(test)]
mod claude_output_tests {
    use super::*;

    #[test]
    fn validates_budget_without_confusing_model_generations() {
        assert_eq!(claude_max_tokens("claude-3-opus", None).unwrap(), 4096);
        assert_eq!(claude_max_tokens("claude-3-5-sonnet-latest", None).unwrap(), 8192);
        assert_eq!(claude_max_tokens("claude-sonnet-4-5", None).unwrap(), 8192);
        assert_eq!(claude_max_tokens("claude-sonnet-4-5", Some(32000)).unwrap(), 32000);
        assert_eq!(claude_max_tokens("claude-sonnet-4-50-unknown", None).unwrap(), 8192);
        assert!(claude_max_tokens("claude-3-opus", Some(8192)).is_err());
        for value in [0, -1, 64001, i64::MAX] {
            assert!(claude_max_tokens("claude-sonnet-4-5", Some(value)).is_err());
        }
        assert!(claude_max_tokens("claude-unknown", Some(9000)).is_err());
    }

    #[test]
    fn incomplete_claude_responses_never_succeed() {
        for reason in ["max_tokens", "refusal", "pause_turn", "tool_use", "unknown"] {
            let response: ClaudeChatResponse = serde_json::from_value(serde_json::json!({
                "stop_reason": reason, "content": [{"type":"text", "text":"A plausible but incomplete summary"}]
            })).unwrap();
            assert!(response.complete_text().is_err(), "accepted {reason}");
        }
        let missing: ClaudeChatResponse = serde_json::from_str(r#"{"content":[{"type":"text","text":"partial"}]}"#).unwrap();
        assert!(missing.complete_text().is_err());
    }

    #[test]
    fn preserves_all_text_blocks_without_exposing_thinking() {
        let response: ClaudeChatResponse = serde_json::from_str(r##"{
            "stop_reason":"end_turn", "content":[
                {"type":"thinking", "thinking":"private reasoning", "signature":"example"},
                {"type":"text", "text":"# Summary\nContent"},
                {"type":"text", "text":"# Decisions\nApproved"}
            ]}"##).unwrap();
        assert_eq!(response.complete_text().unwrap(), "# Summary\nContent\n# Decisions\nApproved");
    }

    #[tokio::test]
    async fn summary_output_setting_round_trips_and_clears() {
        use crate::database::repositories::setting::SettingsRepository;
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        SettingsRepository::save_model_config(&pool, "claude", "claude-sonnet-4-5", "large-v3", None, Some(32000)).await.unwrap();
        assert_eq!(SettingsRepository::get_summary_max_tokens(&pool).await.unwrap(), Some(32000));
        SettingsRepository::save_model_config(&pool, "claude", "claude-sonnet-4-5", "large-v3", None, None).await.unwrap();
        assert_eq!(SettingsRepository::get_summary_max_tokens(&pool).await.unwrap(), None);
        assert!(!include_bytes!("../../migrations/20260914010000_add_summary_max_tokens.sql").contains(&b'\r'));
    }
}

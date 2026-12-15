use super::*;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

enum Script {
    Delayed,
    Stall(usize),
    StopAtReply(usize),
    StopInBody(usize),
}

/// Exercise the actual adapter, chunker and language passes against one local
/// HTTP server. A connection per response keeps the request count observable.
async fn pipeline(
    text: &str,
    language: &str,
    cached: Option<&str>,
    timeout: Option<Duration>,
    script: Script,
) -> (Result<(String, String, i64), SummaryError>, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let client = Client::builder().no_proxy().build().unwrap();
    let token = CancellationToken::new();
    let template: Template = serde_json::from_value(json!({
        "name":"Test", "description":"Synthetic",
        "sections":[{"title":"Notes","instruction":"Summarize","format":"paragraph"}]
    }))
    .unwrap();
    let mut prompts = Vec::new();
    let server = async {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert_ne!(socket.read_line(&mut headers).await.unwrap(), 0);
            }
            assert!(headers.starts_with("POST /v1/chat/completions "));
            let length = headers
                .to_lowercase()
                .lines()
                .find_map(|line| line.strip_prefix("content-length: ")?.parse::<usize>().ok())
                .unwrap();
            let mut request = vec![0; length];
            socket.read_exact(&mut request).await.unwrap();
            let body: Value = serde_json::from_slice(&request).unwrap();
            prompts.push(body["messages"][1]["content"].as_str().unwrap().to_owned());
            let n = prompts.len();
            if matches!(script, Script::Delayed) {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            if matches!(script, Script::Stall(i) | Script::StopInBody(i) if i == n) {
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
                    .await
                    .unwrap();
                if matches!(script, Script::StopInBody(_)) {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    token.cancel();
                }
                std::future::pending::<()>().await;
            }
            let reply = json!({"choices":[{"message":{"content":format!("# Test\nReply {n}")}}]})
                .to_string();
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}",
                        reply.len(),
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            if matches!(script, Script::StopAtReply(i) if i == n) {
                token.cancel();
            }
        }
    };
    let policy = RequestPolicy {
        timeout,
        cancellation: Some(&token),
    };
    let result = tokio::select! {
        _ = server => unreachable!(),
        result = generate_meeting_summary(
            &client, &LLMProvider::Ollama, "fixture", "", text, "", "test", &template, 700,
            Some(&endpoint), None, None, None, None, None, None, policy,
            Some(language), Some("de"), cached,
        ) => result,
        _ = tokio::time::sleep(Duration::from_secs(6)) => panic!("summary pipeline stalled"),
    };
    (result, prompts)
}

#[tokio::test]
async fn each_chunk_combine_report_and_translation_gets_a_fresh_deadline() {
    // At least six requests x 200ms > the one-second per-request budget.
    let (result, prompts) = pipeline(
        &"word ".repeat(480),
        "fr",
        None,
        Some(Duration::from_secs(1)),
        Script::Delayed,
    )
    .await;
    let (translated, english, count) = result.unwrap();
    let chunks = count as usize;
    assert!(chunks >= 3);
    assert_eq!(prompts.len(), chunks + 3);
    assert!(prompts[..chunks]
        .iter()
        .all(|p| p.contains("<transcript_chunk>")));
    assert!(prompts[chunks].contains("<summaries>"));
    assert!(prompts[chunks + 1].contains("<transcript_chunks>"));
    assert!(prompts[chunks + 2].contains("into French"));
    assert!(english.ends_with(&format!("Reply {}", chunks + 2)));
    assert!(translated.ends_with(&format!("Reply {}", chunks + 3)));
}

#[tokio::test]
async fn normalization_and_cached_translation_deadlines_are_terminal() {
    let limit = Some(Duration::from_secs(1));
    let ((normalization, first), (translation, second)) = tokio::join!(
        pipeline("short", "en", None, limit, Script::Stall(2)),
        pipeline(
            "short",
            "es",
            Some("# Test\nEnglish"),
            limit,
            Script::Stall(1)
        ),
    );
    assert_eq!(normalization.unwrap_err(), SummaryError::Timeout(1));
    assert!(first[1].contains("into English"));
    assert_eq!(translation.unwrap_err(), SummaryError::Timeout(1));
    assert_eq!(second.len(), 1);
    assert!(second[0].contains("into Spanish"));
}

#[tokio::test]
async fn stop_at_a_reply_boundary_or_in_a_transform_prevents_later_calls_and_success() {
    for (text, language, policy, script, calls) in [
        ("word ".repeat(480), "fr", None, Script::StopAtReply(1), 1),
        ("short".into(), "fr", None, Script::StopAtReply(1), 1),
        ("short".into(), "fr", None, Script::StopInBody(2), 2),
        (
            "short".into(),
            "en",
            Some(Duration::from_secs(300)),
            Script::StopInBody(2),
            2,
        ),
    ] {
        let (result, prompts) = pipeline(&text, language, None, policy, script).await;
        assert_eq!(result.unwrap_err(), SummaryError::Cancelled);
        assert_eq!(prompts.len(), calls);
    }
}

use reqwest::Client;
use serde::Serialize;
use std::time::{Duration, Instant};

const ORIGINS: [&str; 4] = [
    "https://api.beiapi.top",
    "https://api-cf.beiapi.top",
    "https://api.novapi.cn",
    "https://api.dianapi.cn",
];
const ATTEMPTS: usize = 3;
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Failure {
    Timeout,
    Connection,
    Http(u16),
    InvalidResponse,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Measurement {
    median_ms: Option<u64>,
    successes: usize,
    failures: Vec<Failure>,
}

/// Only the built-in gateways may be probed. No saved connection or key is used.
pub async fn measure(origin: &str) -> crate::config::Result<Measurement> {
    if !ORIGINS.contains(&origin) {
        return Err("只能测速预设 API 地址。".into());
    }
    Ok(measure_status(&super::client()?, &format!("{origin}/api/status"), TIMEOUT).await)
}

async fn measure_status(client: &Client, url: &str, timeout: Duration) -> Measurement {
    let mut samples = Vec::with_capacity(ATTEMPTS);
    let mut failures = Vec::new();
    for _ in 0..ATTEMPTS {
        let started = Instant::now();
        // Bound the whole response, including a stalled body after successful headers.
        match tokio::time::timeout(timeout, check_status(client, url)).await {
            Ok(Ok(())) => samples.push(started.elapsed().as_millis() as u64),
            Ok(Err(error)) => failures.push(error),
            Err(_) => failures.push(Failure::Timeout),
        }
    }
    Measurement {
        median_ms: median(&mut samples),
        successes: samples.len(),
        failures,
    }
}

fn median(samples: &mut [u64]) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_unstable();
    let mid = samples.len() / 2;
    Some(samples[(samples.len() - 1) / 2].midpoint(samples[mid]))
}

async fn check_status(client: &Client, url: &str) -> Result<(), Failure> {
    let response = client
        .get(url)
        .header("Accept", "application/json")
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                Failure::Timeout
            } else {
                Failure::Connection
            }
        })?;
    if !response.status().is_success() {
        return Err(Failure::Http(response.status().as_u16()));
    }
    let json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Err(Failure::InvalidResponse);
    }
    let status = super::bounded_json(response, 256 * 1024)
        .await
        .map_err(|_| Failure::InvalidResponse)?;
    if status["success"] != true {
        return Err(Failure::InvalidResponse);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    #[test]
    fn median_uses_only_the_available_samples() {
        assert_eq!(median(&mut [4910, 420, 383]), Some(420));
        assert_eq!(median(&mut [800, 400]), Some(600));
        assert_eq!(median(&mut [0]), Some(0));
        assert_eq!(median(&mut []), None);
    }

    #[tokio::test]
    async fn custom_addresses_are_never_probed() {
        assert!(measure("https://api.beiapi.top.example").await.is_err());
        assert!(measure("https://api.beiapi.top/v1").await.is_err());
    }

    fn local_client() -> Client {
        Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }

    async fn run_fixture(responses: [(u16, &str, &str); 3]) -> Measurement {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/status", listener.local_addr().unwrap());
        let server = async {
            for (status, mime, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut lines = BufReader::new(&mut stream).lines();
                assert_eq!(
                    lines.next_line().await.unwrap().unwrap(),
                    "GET /api/status HTTP/1.1"
                );
                while let Some(line) = lines.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                    assert!(!line.to_ascii_lowercase().starts_with("authorization:"));
                }
                let reply = format!(
                    "HTTP/1.1 {status} Test\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
            }
        };
        let client = local_client();
        let (served, result) = tokio::join!(
            tokio::time::timeout(TIMEOUT, server),
            measure_status(&client, &url, TIMEOUT)
        );
        served.unwrap();
        result
    }

    #[tokio::test]
    async fn one_success_after_http_errors_keeps_the_gateway_eligible() {
        let result = run_fixture([
            (502, "text/html", ""),
            (429, "application/json", "{}"),
            (
                200,
                "Application/JSON; charset=utf-8",
                r#"{"success":true}"#,
            ),
        ])
        .await;
        assert!(result.median_ms.is_some());
        assert_eq!(result.successes, 1);
        assert_eq!(result.failures, [Failure::Http(502), Failure::Http(429)]);
    }

    #[tokio::test]
    async fn http_success_must_contain_a_valid_gateway_status() {
        let result = run_fixture([
            (200, "text/html", r#"{"success":true}"#),
            (200, "application/json", "not-json"),
            (200, "application/json", r#"{"success":false}"#),
        ])
        .await;
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "medianMs": null, "successes": 0,
                "failures": ["invalidResponse", "invalidResponse", "invalidResponse"]
            })
        );
    }

    #[tokio::test]
    async fn three_stalled_requests_report_timeouts_instead_of_connection_errors() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/status", listener.local_addr().unwrap());
        let client = local_client();
        let result = measure_status(&client, &url, Duration::from_millis(40)).await;
        assert_eq!(result.median_ms, None);
        assert_eq!(
            result.failures,
            [Failure::Timeout, Failure::Timeout, Failure::Timeout]
        );
        drop(listener);
        assert_eq!(check_status(&client, &url).await, Err(Failure::Connection));
    }
}

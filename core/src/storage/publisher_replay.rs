use super::restore_state;
use crate::protocol::{CoreResult, OperationContext};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fmt::Write;
use time::OffsetDateTime;

fn receipt(jti: &str, expires: i64, tolerance: i64, now: i64) -> Option<Value> {
    let expires_at = expires.checked_add(tolerance)?;
    if jti.len() > 256
        || jti.trim().is_empty()
        || jti.chars().any(char::is_control)
        || !(0..=10).contains(&tolerance)
        || expires_at <= now
        || expires_at > now.checked_add(620)?
    {
        return None;
    }
    let mut digest = String::with_capacity(64);
    for byte in Sha256::digest(jti.as_bytes()) {
        write!(digest, "{byte:02x}").ok()?;
    }
    Some(json!({
        "digest": digest,
        "expiresAt": expires_at,
    }))
}

pub(super) fn execute(request: &Value, context: &OperationContext) -> CoreResult<Value> {
    let (Some(jti), Some(issued), Some(expires), Some(tolerance)) = (
        request["jti"].as_str(),
        request["issued"].as_i64(),
        request["expires"].as_i64(),
        request["clockTolerance"].as_i64(),
    ) else {
        return Ok(Value::Null);
    };
    let Some(receipt) = receipt(
        jti,
        expires,
        tolerance,
        OffsetDateTime::now_utc().unix_timestamp(),
    ) else {
        return Ok(Value::Null);
    };
    // Account for the same clock tolerance permitted during identity verification.
    if restore_state::permits_publisher_receipt(request, context, issued.saturating_sub(tolerance))?
    {
        return Ok(receipt);
    }
    Ok(Value::Null)
}

#[cfg(test)]
#[path = "../../tests/unit/publisher_replay.rs"]
mod tests;

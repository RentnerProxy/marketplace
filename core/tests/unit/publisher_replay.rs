use super::{execute, receipt};
use crate::{
    protocol::{OperationContext, WorkerResponse},
    storage::execute_native,
};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[test]
fn receipt_keeps_only_a_digest_for_the_full_acceptance_window() {
    let first = receipt("abc", 300, 10, 100).unwrap();
    assert_eq!(
        first,
        json!({
            "digest": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            "expiresAt": 310,
        })
    );
    assert_eq!(receipt("abc", 300, 10, 309), Some(first));
    assert_eq!(receipt("abc", 300, 10, 310), None);
}

#[test]
fn rejects_invalid_receipt_inputs() {
    for (jti, expires, tolerance) in [
        ("", 300, 10),
        ("\n", 300, 10),
        ("a\0b", 300, 10),
        (&"é".repeat(129), 300, 10),
        ("abc", 300, 11),
        ("abc", 900, 10),
        ("abc", i64::MAX, 10),
    ] {
        assert_eq!(receipt(jti, expires, tolerance, 100), None);
    }
    assert_eq!(
        execute(&json!({"expires": 300}), &OperationContext::cleanup()).unwrap(),
        Value::Null
    );
}

fn native_receipt(request: &Value) -> Value {
    let output = execute_native(&serde_json::to_vec(request).unwrap(), None).unwrap();
    let WorkerResponse::Json(ref output) = output else {
        panic!("expected a JSON receipt");
    };
    output.clone()
}

#[test]
fn native_receipts_respect_persisted_restore_state_and_clock_tolerance() {
    let directory = tempfile::tempdir().unwrap();
    let backup = directory.path().join("backup");
    let storage = directory.path().join("storage");
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let mut request = json!({
        "operation": "publisherReplayReceipt",
        "backupDirectory": backup,
        "storageDirectory": storage,
        "jti": "abc",
        "clockTolerance": 10,
        "issued": now - 20,
        "expires": now + 280,
    });
    assert_eq!(
        native_receipt(&request),
        receipt("abc", now + 280, 10, now).unwrap()
    );

    let cutoff = now - 20;
    let timestamp = OffsetDateTime::from_unix_timestamp(cutoff)
        .unwrap()
        .format(&Rfc3339)
        .unwrap();
    let mut restore = json!({
        "operation": "restoreStateWrite",
        "backupDirectory": backup,
        "storageDirectory": storage,
        "state": {
            "version": 1,
            "status": "completed",
            "phase": "finalizing",
            "percent": 100,
            "processedBytes": 0,
            "totalBytes": 0,
            "startedAt": timestamp,
            "updatedAt": timestamp,
        }
    });
    crate::storage::execute_ref(&restore, &OperationContext::cleanup()).unwrap();
    assert_eq!(native_receipt(&request), Value::Null);
    request["issued"] = json!(cutoff + 10);
    assert_eq!(native_receipt(&request), Value::Null);
    request["issued"] = json!(cutoff + 11);
    assert!(native_receipt(&request).is_object());

    restore["state"]["status"] = json!("running");
    crate::storage::execute_ref(&restore, &OperationContext::cleanup()).unwrap();
    assert_eq!(native_receipt(&request), Value::Null);
}

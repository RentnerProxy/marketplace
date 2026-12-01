use std::io;

use rentnerproxy_app_contracts::Contracts;
use rentnerproxy_artifacts::invalid;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    previous: Value,
    next: Value,
}

pub(super) fn compare(request: Request) -> io::Result<bool> {
    let contracts = Contracts::new().map_err(|error| invalid(error.to_string()))?;
    for release in [&request.previous, &request.next] {
        contracts
            .validate_release(release)
            .map_err(|error| invalid(error.to_string()))?;
    }
    if request.next["appId"] != request.previous["appId"] {
        return Ok(false);
    }
    let previous = request.previous["packages"]
        .as_array()
        .expect("verified packages");
    let next = request.next["packages"]
        .as_array()
        .expect("verified packages");
    Ok(next.iter().all(|package| {
        let next = &package["manifest"];
        previous
            .iter()
            .map(|package| &package["manifest"])
            .find(|before| before["target"] == next["target"])
            .is_some_and(|before| preserves_rights(before, next))
    }))
}

fn preserves_rights(previous: &Value, next: &Value) -> bool {
    if previous["source"]["repositoryId"] != next["source"]["repositoryId"] {
        return false;
    }
    ["capabilities", "providers", "permissions"]
        .into_iter()
        .all(|field| {
            let previous = previous[field].as_array().expect("verified rights");
            let next = next[field].as_array().expect("verified rights");
            next.iter().all(|right| previous.contains(right))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allows_reordering_and_removal_of_rights() {
        let previous = json!({
            "source": {"repositoryId": "123"},
            "capabilities": [
                {"id": "proxy.hosts.read.v1", "scope": "proxyHosts"},
            ],
            "providers": ["monitoring"],
            "permissions": ["inspect", "report"]
        });
        let mut next = previous.clone();
        next["capabilities"] = json!([]);
        next["permissions"] = json!(["report", "inspect"]);
        assert!(preserves_rights(&previous, &next));
    }

    #[test]
    fn requires_review_for_expanded_rights_or_a_different_repository() {
        let previous = json!({
            "source": {"repositoryId": "123"},
            "capabilities": [{"id": "proxy.hosts.read.v1", "scope": "proxyHosts"}],
            "providers": ["monitoring"],
            "permissions": ["inspect"]
        });
        for (field, rights) in [
            (
                "capabilities",
                json!([{"id": "proxy.hosts.manage-owned.v1", "scope": "ownedProxyHosts"}]),
            ),
            ("providers", json!(["monitoring", "dns"])),
            ("permissions", json!(["inspect", "report"])),
        ] {
            let mut next = previous.clone();
            next[field] = rights;
            assert!(!preserves_rights(&previous, &next));
        }
        let mut next = previous.clone();
        next["source"]["repositoryId"] = json!("456");
        assert!(!preserves_rights(&previous, &next));
    }
}

//! A committed transaction has a result for each operation (OzmaDB API/Types.fs).
//! A cancelled insert can coexist with committed writes. It must not be retried as a batch.
use serde_json::Value;

#[derive(PartialEq, Debug)]
pub(super) enum Confirmation {
    Committed,
    Cancelled,
    Unknown,
}

// UserView.vue::redirectOnInsert counts inserts of the main entity across the
// whole transaction, including related forms targeting that same entity.
pub(super) fn single_insert(operations: &[Value], main: &Value) -> Option<usize> {
    let mut inserts = operations.iter().enumerate().filter(|(_, op)| op["type"] == "insert" && op["entity"] == *main);
    let (index, _) = inserts.next()?;
    inserts.next().is_none().then_some(index)
}

pub(super) fn confirm(operations: &[Value], reply: &Value) -> Confirmation {
    let Some(results) = reply["results"].as_array().filter(|a| a.len() == operations.len()) else {
        return Confirmation::Unknown;
    };
    let mut status = Confirmation::Committed;
    for (op, result) in operations.iter().zip(results) {
        if result["type"] != op["type"] {
            return Confirmation::Unknown;
        }
        match op["type"].as_str() {
            Some("update") if result["id"] == op["id"] => {}
            Some("delete") => {}
            Some("insert") if result["id"].is_i64() => {}
            Some("insert") if result.get("id") == Some(&Value::Null) => status = Confirmation::Cancelled,
            _ => return Confirmation::Unknown,
        }
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mixed_transaction_confirmation_does_not_require_a_deleted_id() {
        let ops = [json!({"type":"update","id":7}), json!({"type":"insert"}), json!({"type":"delete","id":4})];
        let mut answer = json!({"results":[{"type":"update","id":7},{"type":"insert","id":123},{"type":"delete"}]});
        assert_eq!(confirm(&ops, &answer), Confirmation::Committed);
        answer["results"][1]["id"] = Value::Null;
        assert_eq!(confirm(&ops, &answer), Confirmation::Cancelled);
        answer["results"][0]["id"] = json!(8);
        assert_eq!(confirm(&ops, &answer), Confirmation::Unknown);
        assert_eq!(confirm(&ops, &json!({"uncertain":true})), Confirmation::Unknown);
        assert_eq!(confirm(&ops, &json!({"results":[]})), Confirmation::Unknown);
    }
}

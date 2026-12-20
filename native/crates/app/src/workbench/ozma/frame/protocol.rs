//! EmbeddedContainer.vue and ozma-embedded/src/types.ts. The legacy client can resize but cannot write.
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Version {
    Legacy,
    V1,
}

impl Version {
    pub(super) fn push(self, value: &Value) -> Value {
        match self {
            Self::Legacy => json!({"name":"updateValue","payload":value}),
            Self::V1 => json!({"type":"updateValue","update":{"value":value}}),
        }
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Request {
    Ready,
    Resize(f32),
    Update(Value),
    Goto(Value),
    IdToken,
}

#[derive(Debug, PartialEq)]
pub(super) enum Error {
    Bad(&'static str),
    Unknown,
}

pub(super) fn response(id: Value, result: Result<Option<Value>, Error>) -> Value {
    match result {
        Ok(None) => json!({"type":"response","id":id,"status":"ok"}),
        Ok(Some(value)) => json!({"type":"response","id":id,"status":"ok","result":value}),
        Err(error) => {
            let (kind, message) = match error {
                Error::Bad(message) => ("badRequest", message),
                Error::Unknown => ("unknownRequest", "Unknown request"),
            };
            json!({"type":"response","id":id,"status":"error","error":kind,"message":message})
        }
    }
}

#[derive(Debug)]
pub(super) struct Call {
    pub id: Option<Value>,
    pub request: Result<Request, Error>,
}

fn height(value: &Value) -> Option<f32> {
    value.as_f64().filter(|h| *h >= 0.).map(|h| h.min(1200.) as f32)
}

// A UserView's ordinary link handler also understands action buttons. Only the two shapes
// in ozma-embedded's Link union can reach the confirmation dialog from a page.
fn link_allowed(link: &Value) -> bool {
    let Some(fields) = link.as_object() else { return false };
    if let Some(href) = link["href"].as_str() {
        return fields.keys().all(|key| matches!(key.as_str(), "href" | "target")) && super::bridge::page_url(href).is_ok();
    }
    let Some(reference) = link["ref"].as_object() else { return false };
    fields
        .keys()
        .all(|key| matches!(key.as_str(), "ref" | "args" | "defaultValues" | "default_values" | "new" | "target"))
        && reference.keys().all(|key| matches!(key.as_str(), "name" | "schema"))
        && reference.get("name").and_then(Value::as_str).is_some_and(|name| !name.is_empty())
        && reference.get("schema").is_none_or(|schema| schema.as_str().is_some_and(|schema| !schema.is_empty()))
        && ["args", "defaultValues", "default_values"].iter().all(|key| fields.get(*key).is_none_or(Value::is_object))
        && fields.get("new").is_none_or(Value::is_boolean)
}

pub(super) fn decode(version: &mut Option<Version>, mut message: Value) -> Option<Call> {
    if message["name"] == "ready" {
        *version = Some(Version::Legacy);
        return Some(Call {
            id: None,
            request: Ok(Request::Ready),
        });
    }
    if message["type"] != "request" {
        if *version == Some(Version::Legacy) && message["name"] == "changeHeight" {
            return Some(Call {
                id: None,
                request: Ok(Request::Resize(height(&message["payload"])?)),
            });
        }
        return None;
    }
    let id = message.get_mut("id").map(Value::take).unwrap_or_default();
    let mut data = message["request"].take();
    let request = match data["type"].as_str() {
        Some("ready") if data["version"].as_f64() == Some(1.) => {
            *version = Some(Version::V1);
            Ok(Request::Ready)
        }
        Some("ready") => {
            *version = None;
            Err(Error::Bad("Unsupported API version"))
        }
        _ if *version != Some(Version::V1) => Err(Error::Bad("API version 1 is not ready")),
        Some("changeHeight") => height(&data["height"]).map(Request::Resize).ok_or(Error::Bad("Invalid height")),
        Some("updateValue") => data.get_mut("rawValue").map(|v| Request::Update(v.take())).ok_or(Error::Bad("Invalid value")),
        Some("goto") if link_allowed(&data["link"]) => Ok(Request::Goto(data["link"].take())),
        Some("goto") => Err(Error::Bad("Invalid link")),
        Some("idToken") => Ok(Request::IdToken),
        _ => Err(Error::Unknown),
    };
    Some(Call { id: Some(id), request })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(version: &mut Option<Version>, request: Value) -> Result<Request, Error> {
        let call = decode(version, json!({"type":"request","id":17,"request":request})).unwrap();
        assert_eq!(call.id, Some(json!(17)));
        call.request
    }

    #[test]
    fn legacy_ready_only_enables_value_push_and_height() {
        let mut version = None;
        let resize = json!({"name":"changeHeight","payload":84.5});
        assert!(decode(&mut version, resize.clone()).is_none());
        let ready = decode(&mut version, json!({"name":"ready"})).unwrap();
        assert_eq!(ready.request, Ok(Request::Ready));
        assert_eq!(ready.id, None);
        assert_eq!(version.unwrap().push(&json!({"x":[1,2]})), json!({"name":"updateValue","payload":{"x":[1,2]}}));
        assert_eq!(decode(&mut version, resize).unwrap().request, Ok(Request::Resize(84.5)));
        assert!(call(&mut version, json!({"type":"updateValue","rawValue":42})).is_err());
    }

    #[test]
    fn ready_negotiation_preserves_json_types_and_invalidates_previous_versions() {
        let mut version = None;
        let edit = json!({"type":"updateValue","rawValue":null});
        assert!(call(&mut version, edit.clone()).is_err());
        assert_eq!(call(&mut version, json!({"type":"ready","version":1})), Ok(Request::Ready));
        assert_eq!(
            version.unwrap().push(&json!([true, null, 2])),
            json!({"type":"updateValue","update":{"value":[true,null,2]}})
        );
        assert_eq!(call(&mut version, edit.clone()), Ok(Request::Update(Value::Null)));
        assert!(call(&mut version, json!({"type":"updateValue"})).is_err());
        assert_eq!(call(&mut version, json!({"type":"changeHeight","height":99999})), Ok(Request::Resize(1200.)));
        assert!(call(&mut version, json!({"type":"changeHeight","height":-1})).is_err());
        assert!(call(&mut version, json!({"type":"ready","version":2})).is_err());
        assert_eq!(version, None);
        assert!(call(&mut version, edit).is_err());
    }

    #[test]
    fn goto_only_accepts_user_view_references_and_http_links() {
        let mut version = Some(Version::V1);
        for link in [
            json!({"href":"https://example.org/path","target":"blank"}),
            json!({"ref":{"schema":"crm","name":"orders"},"args":{"id":4}}),
        ] {
            assert_eq!(call(&mut version, json!({"type":"goto","link":link})), Ok(Request::Goto(link)));
        }
        for link in [
            json!({"ref":{"name":"orders"},"action":{"name":"run"}}),
            json!({"href":"command:run"}),
            json!({"href":"file:///tmp/test"}),
            json!({"href":"https://example.org","command":"run"}),
        ] {
            assert!(call(&mut version, json!({"type":"goto","link":link})).is_err());
        }
        let unknown = call(&mut version, json!({"type":"action","name":"run"}));
        assert_eq!(unknown, Err(Error::Unknown));
        assert_eq!(response(json!("id"), Err(Error::Unknown))["error"], "unknownRequest");
    }
}

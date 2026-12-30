//! Only presentation data crosses this boundary. Platform adapters retain
//! access to encrypted storage, authentication and the live SDK handles.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub title: String,
    pub locale: Option<String>,
    pub dark: Option<bool>,
    pub accent: Option<String>,
    pub palette: Option<Palette>,
    pub art: Option<Artwork>,
    pub mode: Option<String>,
    pub branch: Option<String>,
    pub usage: Option<Usage>,
    #[serde(default)]
    pub inspector: Vec<Inspection>,
    #[serde(default)]
    pub open_inspector: bool,
    pub status: Option<String>,
    pub error: Option<String>,
    pub recovery: Option<Recovery>,
    #[serde(default)]
    pub raise: bool,
    #[serde(default)]
    pub loading: bool,
    pub active: Option<String>,
    pub sessions: Vec<Session>,
    pub messages: Vec<Message>,
    #[serde(default)]
    pub keep_messages: usize,
    #[serde(default)]
    pub keep_sessions: bool,
    #[serde(default)]
    pub keep_tools: bool,
    #[serde(default)]
    pub can_search: bool,
    #[serde(default)]
    pub can_complete: bool,
    pub completion: Option<Completion>,
    #[serde(default)]
    pub escape_stops: bool,
    pub escape_tool: Option<String>,
    pub heading: Option<String>,
    pub context: Option<String>,
    pub draft: Option<String>,
    pub draft_patch: Option<DraftPatch>,
    #[serde(default)]
    pub touch: bool,
    #[serde(default)]
    pub steer_on_enter: bool,
    pub can_steer: Option<bool>,
    #[serde(default)]
    pub can_send_files: bool,
    pub placeholder: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub can_send: bool,
    pub can_stop: Option<bool>,
    #[serde(default)]
    pub can_queue: bool,
    #[serde(default)]
    pub queued: Vec<String>,
    #[cfg(not(target_arch = "wasm32"))]
    pub outbox: Option<Vec<Reserved>>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub tools: Vec<Tool>,
    pub question: Option<Question>,
    pub delivery: Option<Delivery>,
}

#[derive(Deserialize)]
pub struct Palette {
    pub canvas: String,
    pub rail: String,
    pub field: String,
    pub raised: String,
    pub ink: String,
    pub muted: String,
    pub alert: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Artwork {
    pub image: Option<String>,
    pub background: Option<String>,
    pub portrait: Option<String>,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub image_tool: Option<String>,
    pub portrait_tool: Option<String>,
}

#[derive(Deserialize)]
pub struct Usage {
    pub label: String,
    pub fraction: Option<f32>,
}

#[derive(Deserialize)]
pub struct Recovery {
    pub label: String,
    pub tool: String,
}

#[derive(Deserialize)]
pub struct Inspection {
    pub title: String,
    pub rows: Vec<Reading>,
    pub block: Option<InspectionBlock>,
}

#[derive(Deserialize)]
pub struct InspectionBlock {
    pub kind: BlockKind,
    pub text: String,
    pub language: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BlockKind {
    Code,
    Diff,
    Markdown,
    Text,
}

#[derive(Deserialize)]
pub struct Reading {
    pub label: String,
    pub value: Option<String>,
    pub tool: Option<String>,
}

#[derive(Deserialize)]
pub struct DraftPatch {
    pub before: String,
    pub after: String,
    pub cursor: Option<usize>,
}

#[derive(Deserialize, PartialEq)]
pub struct Session {
    pub key: String,
    pub title: String,
    pub project: Option<String>,
    #[serde(rename = "projectKey")]
    pub project_key: Option<String>,
    pub host: Option<String>,
    pub time: Option<String>,
    pub subtitle: Option<String>,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub unread: bool,
}

#[derive(Deserialize, PartialEq, Copy, Clone)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    Tool,
    System,
    Error,
    Thinking,
}

#[derive(Deserialize, PartialEq)]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub text: String,
    #[serde(rename = "questionPreview")]
    pub question_preview: Option<String>,
    #[serde(rename = "foldPreview")]
    pub fold_preview: Option<Box<str>>,
    pub label: Option<String>,
    pub time: Option<String>,
    #[serde(default)]
    pub live: bool,
    pub detail: Option<String>,
}

impl Message {
    pub fn foldable(&self) -> bool {
        (self.role == Role::System && self.fold_preview.is_some())
            || (matches!(self.role, Role::Tool | Role::Thinking) && self.text.len() > 260)
    }
}

#[derive(Deserialize, PartialEq, Eq, Default, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    Toolbar,
    #[default]
    Menu,
    Composer,
    Sidebar,
    Inspector,
}

#[derive(Deserialize)]
pub struct Tool {
    pub id: String,
    pub label: String,
    pub hint: Option<String>,
    pub shortcut: Option<String>,
    pub group: Option<String>,
    #[serde(rename = "searchQuery")]
    pub search_query: Option<String>,
    #[serde(default)]
    pub chosen: bool,
    #[serde(default)]
    pub place: Place,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Deserialize)]
pub struct Completion {
    pub ticket: String,
    pub items: Vec<Suggestion>,
    pub notice: Option<String>,
    #[serde(default)]
    pub retry: bool,
}

#[derive(Deserialize)]
pub struct Suggestion {
    pub label: String,
    pub hint: Option<String>,
    pub insert: String,
    pub cursor: Option<usize>,
    pub command: Option<String>,
}

#[derive(Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum CompletionKind {
    Slash,
    File,
    History,
    Prompt,
}

#[derive(Deserialize)]
pub struct Attachment {
    pub id: String,
    pub label: String,
    pub hint: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub pending: bool,
    #[serde(default)]
    pub removable: bool,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnswerInput {
    pub placeholder: String,
    pub submit: String,
    pub prefill: Option<String>,
    #[serde(default)]
    pub multiline: bool,
    #[serde(default)]
    pub allow_empty: bool,
    #[serde(default)]
    pub enter_submits: bool,
}

#[derive(Deserialize, PartialEq)]
pub struct Question {
    pub id: String,
    pub title: String,
    pub text: String,
    pub choices: Vec<Choice>,
    pub input: Option<AnswerInput>,
    pub ask: Option<Ask>,
    #[serde(default, rename = "escapeCancels")]
    pub escape_cancels: bool,
}

#[derive(Deserialize, PartialEq)]
pub struct Ask {
    pub questions: Vec<AskField>,
    #[serde(default)]
    pub timed: bool,
    #[serde(default)]
    pub form: bool,
}

fn enabled() -> bool {
    true
}

#[derive(Deserialize, PartialEq)]
pub struct AskField {
    pub id: String,
    pub header: Option<String>,
    pub question: String,
    pub options: Vec<AskOption>,
    pub recommended: Option<usize>,
    #[serde(default)]
    pub multi: bool,
    #[serde(default = "enabled")]
    pub required: bool,
    #[serde(default = "enabled")]
    pub other: bool,
    #[serde(default)]
    pub select: bool,
    #[serde(default)]
    pub multiline: bool,
    pub initial: Option<Vec<usize>>,
    pub prefill: Option<String>,
    pub placeholder: Option<String>,
}

#[derive(Deserialize, PartialEq)]
pub struct AskOption {
    pub label: String,
    pub description: Option<String>,
    pub preview: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Serialize)]
pub struct AnswerItem<'a> {
    pub id: &'a str,
    pub selected: &'a [usize],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom: Option<&'a str>,
}

#[derive(Deserialize, PartialEq)]
pub struct Choice {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub local: bool,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Deserialize, PartialEq)]
pub struct Reserved {
    pub ticket: String,
    pub text: String,
}

#[derive(Deserialize)]
pub struct Delivery {
    pub ticket: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Action<'a> {
    Complete {
        key: &'a str,
        ticket: &'a str,
        kind: CompletionKind,
        query: &'a str,
        quoted: bool,
        start: usize,
        end: usize,
    },
    #[serde(rename = "dismissFiles")]
    DismissFiles {
        key: &'a str,
        ticket: &'a str,
    },
    Pick {
        key: &'a str,
        ticket: &'a str,
        command: &'a str,
    },
    Search {
        key: &'a str,
        query: &'a str,
    },
    Focus {
        key: &'a str,
        focused: bool,
    },
    Open {
        key: &'a str,
    },
    Back {
        key: &'a str,
    },
    New {
        key: &'a str,
    },
    Reload {
        key: &'a str,
    },
    Stop {
        key: &'a str,
    },
    Draft {
        key: &'a str,
        text: &'a str,
    },
    #[cfg(not(target_arch = "wasm32"))]
    Reserve {
        key: &'a str,
        ticket: &'a str,
        text: &'a str,
    },
    #[cfg(not(target_arch = "wasm32"))]
    Recall {
        key: &'a str,
        ticket: &'a str,
    },
    #[cfg(not(target_arch = "wasm32"))]
    Retire {
        key: &'a str,
        ticket: &'a str,
    },
    Send {
        key: &'a str,
        text: &'a str,
        ticket: &'a str,
        queue: bool,
        steer: bool,
        #[cfg(not(target_arch = "wasm32"))]
        #[serde(skip_serializing_if = "Option::is_none")]
        reserved: Option<bool>,
        #[serde(rename = "attachmentIds", skip_serializing_if = "Vec::is_empty")]
        attachment_ids: Vec<&'a str>,
    },
    #[serde(rename = "removeAttachment")]
    RemoveAttachment {
        key: &'a str,
        id: &'a str,
    },
    Tool {
        key: &'a str,
        id: &'a str,
    },
    Answer {
        key: &'a str,
        id: &'a str,
        choice: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        answers: Option<Vec<AnswerItem<'a>>>,
    },
    Detail {
        key: &'a str,
        id: &'a str,
    },
    Link {
        key: &'a str,
        url: &'a str,
    },
}

impl Frame {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let frame: Self = serde_json::from_str(raw)
            .map_err(|error| format!("Invalid workspace data: {error}"))?;
        if frame.active.as_deref() == Some("")
            || frame.sessions.iter().any(|row| row.key.is_empty())
        {
            return Err("Missing conversation key".into());
        }
        Ok(frame)
    }

    pub fn key(&self) -> &str {
        self.active.as_deref().unwrap_or("")
    }
    pub fn can_stop(&self) -> bool {
        self.can_stop.unwrap_or(self.running)
    }
}

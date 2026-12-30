use super::*;
use rune::{Env, Ime, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;

struct Screen {
    ui: Runtime<Workspace>,
    events: Rc<RefCell<Vec<Value>>>,
}
fn frame(changes: Value) -> Frame {
    let mut base = json!({"title":"CUELO", "active":"one", "canSend":true,
        "sessions":[{"key":"one","title":"Test","project":"Home"}, {"key":"two","title":"다음","project":"Home"}],
        "messages":[], "tools":[{"id":"file","shortcut":"Ctrl+P","label":"파일"},
            {"id":"closed","shortcut":"Ctrl+Shift+F","label":"프로젝트","disabled":true}]});
    base.as_object_mut()
        .unwrap()
        .extend(changes.as_object().unwrap().clone());
    Frame::parse(&base.to_string()).unwrap()
}
impl Screen {
    fn new(changes: Value) -> Self {
        let events = Rc::new(RefCell::new(vec![]));
        let log = Rc::clone(&events);
        let app = application(
            frame(changes),
            Box::new(move |action| {
                log.borrow_mut().push(serde_json::to_value(action).unwrap());
                Ok(())
            }),
        );
        let mut ui = app.headless_runtime(
            (390., 800.),
            Env {
                system_dark: true,
                scale: 1.,
            },
        );
        ui.frame(0.);
        Self { ui, events }
    }
    fn click(&mut self, key: &str) {
        let (x, y) = self
            .ui
            .find(key)
            .unwrap_or_else(|| panic!("Not visible: {key}"));
        self.ui.pointer_down(x, y);
        self.ui.pointer_up(x, y);
        self.ui.frame(1. / 60.);
    }
    fn key(&mut self, key: Key, mods: Mods) {
        self.ui.key(KeyEvent { key, mods });
        self.ui.frame(1. / 60.);
    }
    fn commit(&mut self, text: &str) {
        self.ui.ime(Ime::Commit(text.into()));
        self.ui.frame(1. / 60.);
    }
    fn update(&mut self, changes: Value) {
        self.ui.update(|s, tx| s.apply(frame(changes), tx));
        self.ui.frame(1. / 60.);
    }
    fn actions(&self, action: &str) -> Vec<Value> {
        self.events
            .borrow()
            .iter()
            .filter(|e| e["type"] == action)
            .cloned()
            .collect()
    }
}
const CTRL: Mods = Mods {
    cmd: true,
    ctrl: true,
    ..Mods::NONE
};

#[test]
fn composition_and_late_receipts_do_not_resend_or_erase_more_typing() {
    let mut screen = Screen::new(json!({}));
    screen.click("composer");
    screen.ui.ime(Ime::Preedit("ㅎ".into(), None, vec![]));
    screen.key(Key::Enter, Mods::NONE);
    assert!(screen.actions("send").is_empty());
    screen.commit("한글");
    screen.key(Key::Enter, Mods::NONE);
    screen.key(Key::Enter, Mods::NONE);
    let sends = screen.actions("send");
    assert_eq!(sends.len(), 1);
    assert_eq!(sends[0]["text"], "한글");
    screen.commit(" 계속");
    screen.update(json!({"delivery":{"ticket":sends[0]["ticket"],"ok":true}}));
    screen.key(Key::Enter, Mods::NONE);
    let last = screen.actions("send").pop().unwrap();
    assert_eq!(last["text"], "한글 계속");
    screen.update(
        json!({"active":"two", "draft":"둘", "delivery":{"ticket":last["ticket"],"ok":false}}),
    );
    screen.click("send");
    let last = screen.actions("send").pop().unwrap();
    assert_eq!(
        (last["key"].as_str(), last["text"].as_str()),
        (Some("two"), Some("둘"))
    );
}

#[test]
fn return_between_x11_clear_and_commit_sends_only_the_complete_message() {
    for prefix in ["", "한"] {
        for split_frame in [true, false] {
            let mut screen = Screen::new(json!({"draft":prefix}));
            screen.click("composer");
            screen
                .ui
                .ime(Ime::Preedit("글".into(), Some((3, 3)), vec![]));
            if split_frame {
                screen.ui.frame(1. / 60.);
            }
            screen.ui.ime(Ime::Preedit(String::new(), None, vec![]));
            if split_frame {
                screen.ui.frame(1. / 60.);
            }
            screen.key(Key::Enter, Mods::NONE);
            assert!(screen.actions("send").is_empty());
            screen.commit("글");
            let sends = screen.actions("send");
            assert_eq!(sends.len(), 1);
            assert_eq!(sends[0]["text"], format!("{prefix}글"));
            screen.update(json!({"delivery":{"ticket":sends[0]["ticket"],"ok":true}}));
            screen.key(Key::Enter, Mods::NONE);
            assert_eq!(screen.actions("send").len(), 1);
        }
    }
}

#[test]
fn cancelled_composition_cannot_submit_a_later_or_different_edit() {
    for case in ["typed", "different", "late", "switched"] {
        let mut screen = Screen::new(json!({"draft":"한"}));
        screen.click("composer");
        screen.ui.ime(Ime::Preedit("글".into(), None, vec![]));
        screen.ui.ime(Ime::Preedit(String::new(), None, vec![]));
        screen.key(Key::Enter, Mods::NONE);
        match case {
            "typed" => screen.key(Key::Text("글".into()), Mods::NONE),
            "different" => screen.commit("국"),
            "late" => {
                screen.ui.frame(0.25);
                screen.commit("글");
            }
            _ => {
                screen.update(json!({"active":"two", "draft":"이동"}));
                screen.click("composer");
                screen.commit("글");
            }
        }
        assert!(screen.actions("send").is_empty(), "{case}");
        screen.key(Key::Enter, Mods::NONE);
        let sends = screen.actions("send");
        assert_eq!(sends.len(), 1);
        assert_eq!(
            sends[0]["text"],
            match case {
                "switched" => "이동글",
                "different" => "한국",
                _ => "한글",
            }
        );
    }
}

#[test]
fn an_ime_return_cannot_pick_up_an_attachment_added_after_the_key() {
    let mut screen = Screen::new(json!({"draft":"한"}));
    screen.click("composer");
    screen.ui.ime(Ime::Preedit("글".into(), None, vec![]));
    screen.ui.ime(Ime::Preedit(String::new(), None, vec![]));
    screen.key(Key::Enter, Mods::NONE);
    screen.update(json!({"attachments":[{"id":"next","label":"검토 후 첨부"}]}));
    screen.commit("글");
    assert!(screen.actions("send").is_empty());
    screen.key(Key::Enter, Mods::NONE);
    let sends = screen.actions("send");
    assert_eq!(sends.len(), 1);
    assert_eq!(sends[0]["text"], "한글");
}

#[test]
fn a_delivery_during_preedit_is_settled_only_after_ime_finishes() {
    for commit in [false, true] {
        let mut screen = Screen::new(json!({"draft":"이미 전송"}));
        screen.click("composer");
        screen.key(Key::Enter, Mods::NONE);
        let first = screen.actions("send").pop().unwrap();
        screen.ui.ime(Ime::Preedit("ㅎ".into(), None, vec![]));
        // Rune queues input separately from host updates. Deliver the preedit
        // to the field before resolving the asynchronous send.
        screen.ui.frame(1. / 60.);
        screen.ui.update(|s, _| assert!(s.editor.is_composing()));
        screen.update(json!({"delivery":{"ticket":first["ticket"],"ok":true}}));
        screen.key(Key::Enter, Mods::NONE);
        assert_eq!(screen.actions("send").len(), 1);
        if commit {
            screen.commit("한");
        } else {
            screen.ui.ime(Ime::Preedit(String::new(), None, vec![]));
            screen.ui.frame(1. / 60.);
        }
        screen.key(Key::Enter, Mods::NONE);
        if commit {
            assert_eq!(screen.actions("send")[1]["text"], "이미 전송한");
        } else {
            assert_eq!(screen.actions("send").len(), 1);
            screen.commit("다음 요청");
            screen.key(Key::Enter, Mods::NONE);
            assert_eq!(screen.actions("send")[1]["text"], "다음 요청");
        }
    }
}

#[test]
fn claimed_drafts_allow_parallel_followups_and_never_clear_the_next_edit() {
    let mut screen = Screen::new(json!({"steerOnEnter":true}));
    screen.click("composer");
    for (i, text) in ["첫 요청", "바로 반영", "나중 요청"].iter().enumerate() {
        screen.commit(text);
        screen.key(
            Key::Enter,
            Mods {
                alt: i == 2,
                ..Mods::NONE
            },
        );
        let sent = screen.actions("send");
        assert_eq!(sent.len(), i + 1);
        assert_eq!(sent[i]["text"], *text);
        assert_eq!(sent[i]["queue"], i != 0);
        assert_eq!(sent[i]["steer"], i == 1);
        screen.ui.update(|s, _| {
            assert!(!s.take_draft("old"));
            let ticket = sent[i]["ticket"].as_str().unwrap();
            assert!(s.take_draft(ticket));
            assert!(!s.take_draft(ticket));
            assert!(s.editor.text.is_empty());
        });
        screen.update(json!({"draft":text, "canQueue":true,"running":true,"steerOnEnter":true}));
    }
    screen.commit("첫 요청");
    let sent = screen.actions("send");
    for i in [2, 0, 1, 1] {
        screen.update(json!({"delivery":{"ticket":sent[i]["ticket"],"ok":true}}));
    }
    screen
        .ui
        .update(|s, _| assert_eq!(s.editor.text, "첫 요청"));
}

#[test]
fn refused_draft_is_restored_once_and_cannot_cross_sessions() {
    let mut screen = Screen::new(json!({}));
    screen.click("composer");
    screen.commit("거절");
    screen.key(Key::Enter, Mods::NONE);
    let sent = screen.actions("send");
    let ticket = sent[0]["ticket"].as_str().unwrap();
    screen.ui.update(|s, _| assert!(s.take_draft(ticket)));
    screen.commit("새 초안");
    let patch = json!({"before":"새 초안","after":"거절\n\n새 초안"});
    for _ in 0..2 {
        screen.update(json!({"delivery":{"ticket":ticket,"ok":false},"draftPatch":patch}));
    }
    screen
        .ui
        .update(|s, _| assert_eq!(s.editor.text, "거절\n\n새 초안"));
    screen.ui.update(|s, _| {
        assert!(
            s.editor.focused && s.sendable(),
            "restored draft: focused={} sendable={}",
            s.editor.focused,
            s.sendable()
        )
    });
    screen.key(Key::Enter, Mods::NONE);
    let sent = screen.actions("send");
    assert_eq!(sent.len(), 2, "retry after restoring an unsent draft");
    let ticket = sent[1]["ticket"].as_str().unwrap();
    screen.ui.update(|s, _| assert!(s.take_draft(ticket)));
    screen.update(json!({"active":"two","draft":"둘","delivery":{"ticket":ticket,"ok":false}}));
    screen.ui.update(|s, _| assert_eq!(s.editor.text, "둘"));
}

fn reserve_burst(screen: &mut Screen) -> Vec<Value> {
    screen.click("composer");
    for (text, alt) in [("hold h0", false), ("queue q0", true), ("steer s0", false)] {
        screen.commit(text);
        screen.key(Key::Enter, Mods { alt, ..Mods::NONE });
    }
    let records = screen.actions("reserve");
    assert_eq!(
        records
            .iter()
            .map(|v| v["text"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["hold h0", "queue q0", "steer s0"]
    );
    let sent = screen.actions("send");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["ticket"], records[0]["ticket"]);
    assert_eq!(sent[0]["reserved"], true);
    assert_eq!(sent[0]["queue"], false);
    assert_eq!(sent[0]["steer"], false);
    records
}

#[test]
fn native_outbox_preserves_burst_boundaries_and_exact_delivery_lanes() {
    let mut screen = Screen::new(json!({"outbox":[], "steerOnEnter":true}));
    let rows = reserve_burst(&mut screen);
    screen.commit("미전송");
    // Neither a stale editor echo nor an obsolete delivery may retransmit.
    screen.update(
        json!({"outbox":rows,"draft":"hold h0","running":true,"canQueue":true,
        "steerOnEnter":true, "delivery":{"ticket":"old", "ok":true}}),
    );
    assert_eq!(screen.actions("send").len(), 1);
    screen.update(json!({"outbox":&rows[1..],"delivery":{"ticket":rows[0]["ticket"],"ok":true}}));
    assert_eq!(screen.actions("send").len(), 1);
    for i in 1..3 {
        screen.update(
            json!({"outbox":&rows[i..],"running":true,"canQueue":true,"steerOnEnter":true,
            "delivery":{"ticket":rows[i-1]["ticket"], "ok":true}}),
        );
        let sent = screen.actions("send");
        assert_eq!(sent.len(), i + 1);
        assert_eq!(sent[i]["ticket"], rows[i]["ticket"]);
        assert_eq!(sent[i]["text"], rows[i]["text"]);
        assert_eq!(sent[i]["queue"], true);
        assert_eq!(sent[i]["steer"], i == 2);
    }
    screen.update(json!({"outbox":[],"delivery":{"ticket":rows[2]["ticket"], "ok":true}}));
    screen.ui.update(|s, _| assert_eq!(s.editor.text, "미전송"));
    assert_eq!(screen.actions("send").len(), 3);
}

#[test]
fn native_outbox_never_replays_on_rejection_switch_stop_expiry_or_restart() {
    for case in [
        "failed",
        "switched",
        "stopped",
        "timed-out",
        "restarted",
        "mismatched",
    ] {
        let mut screen = Screen::new(json!({"outbox":[], "steerOnEnter":true}));
        let rows = reserve_burst(&mut screen);
        let ack = json!({"ticket":rows[0]["ticket"], "ok":case!="failed"});
        match case {
            "switched" => screen.update(json!({"active":"two","outbox":[]})),
            "stopped" => screen.ui.update(|s, _| s.stop()),
            "restarted" => screen = Screen::new(json!({"outbox":rows})),
            "timed-out" | "mismatched" => {
                let mut invalid = rows[1].clone();
                invalid["text"] = json!("changed");
                screen.update(json!({"outbox":[invalid],"delivery":ack,"running":case=="mismatched","canQueue":true}));
                screen.ui.frame(2.5);
            }
            _ => (),
        }
        screen.update(json!({"outbox":rows,"running":true,"canQueue":true,"steerOnEnter":true,"delivery":ack}));
        assert_eq!(
            screen.actions("send").len(),
            usize::from(case != "restarted"),
            "{case}"
        );
        if case != "restarted" {
            let retired = screen.actions("retire");
            assert_eq!(
                retired.iter().map(|v| &v["ticket"]).collect::<Vec<_>>(),
                [&rows[1]["ticket"], &rows[2]["ticket"]],
                "{case}"
            );
        }
        screen.click("recall-0");
        assert_eq!(screen.actions("recall")[0]["ticket"], rows[0]["ticket"]);
        assert_eq!(
            screen.actions("send").len(),
            usize::from(case != "restarted")
        );
    }
}

#[test]
fn rejected_reservation_does_not_overwrite_newer_keyboard_input() {
    for next in ["", "후속 초안"] {
        let mut screen = Screen::new(json!({"outbox":[], "draft":"원본"}));
        screen.click("composer");
        screen.key(Key::Enter, Mods::NONE);
        let saved = screen.actions("reserve").pop().unwrap();
        if !next.is_empty() {
            screen.commit(next);
        }
        screen.update(json!({"outbox":[],"delivery":{"ticket":saved["ticket"], "ok":false, "error":"not persisted"}}));
        screen.ui.update(|s, _| {
            assert_eq!(s.editor.text, if next.is_empty() { "원본" } else { next });
            if !next.is_empty() {
                assert_eq!(s.recoverable().next().unwrap().text, "원본");
            }
        });
        assert_eq!(screen.actions("send").len(), 1);
    }
}

#[test]
fn file_only_submission_requires_ready_files_and_exact_ticket() {
    let mut screen = Screen::new(json!({}));
    screen.click("composer");
    screen.key(Key::Enter, Mods::NONE);
    assert!(screen.actions("send").is_empty());
    screen.update(json!({"canSendFiles":true}));
    screen.click("send");
    let first = screen.actions("send").pop().unwrap();
    assert_eq!(first["text"], "");
    screen.update(json!({"canSendFiles":true,"delivery":{"ticket":"other", "ok":true}}));
    screen.click("send");
    assert_eq!(screen.actions("send").len(), 1);
    screen.update(json!({"canSendFiles":true,"delivery":{"ticket":first["ticket"], "ok":false}}));
    screen.click("send");
    assert_ne!(
        screen.actions("send").last().unwrap()["ticket"],
        first["ticket"]
    );
}

#[test]
fn mobile_newline_and_running_steer_or_followup_are_distinct() {
    let mut screen =
        Screen::new(json!({"touch":true,"canQueue":true,"running":true,"canSteer":true}));
    screen.click("composer");
    screen.commit("첫 줄");
    screen.key(Key::Enter, Mods::NONE);
    screen.commit("다음 줄");
    assert!(screen.actions("send").is_empty());
    screen.key(Key::Enter, CTRL);
    let first = screen.actions("send").pop().unwrap();
    assert_eq!(first["text"], "첫 줄\n다음 줄");
    assert_eq!(first["steer"], false);
    assert_eq!(first["queue"], true);
    screen.update(json!({"canQueue":true, "running":true, "steerOnEnter":true,"delivery":{"ticket":first["ticket"],"ok":true}}));
    screen.commit("지금");
    screen.key(Key::Enter, Mods::NONE);
    let second = screen.actions("send").pop().unwrap();
    assert_eq!(second["text"], "지금");
    assert_eq!(second["steer"], true);
    screen.update(json!({"canQueue":true, "running":true, "steerOnEnter":true,"delivery":{"ticket":second["ticket"],"ok":false}}));
    screen.key(
        Key::Enter,
        Mods {
            alt: true,
            ..Mods::NONE
        },
    );
    let third = screen.actions("send").pop().unwrap();
    assert_eq!(third["steer"], false);
    assert_eq!(third["queue"], true);
    screen.click("stop");
    assert_eq!(screen.actions("stop"), [json!({"type":"stop","key":"one"})]);
}

#[test]
fn sdk_edits_apply_once_without_overwriting_newer_input() {
    let mut screen = Screen::new(json!({"draft":"이전"}));
    screen.update(json!({"draftPatch":{"before":"이전", "after":"병합"}}));
    assert_eq!(
        screen.actions("draft"),
        [json!({"type":"draft", "text":"병합", "key":"one"})]
    );
    screen.update(json!({"draftPatch":{"before":"이전", "after":"오래된 값"}}));
    screen.click("send");
    assert_eq!(screen.actions("send")[0]["text"], "병합");
}

#[test]
fn quick_switch_and_advertised_commands_do_not_cross_selection() {
    let mut screen = Screen::new(json!({}));
    screen.key(Key::Command('k'), CTRL);
    screen.commit("home");
    screen.key(Key::Down, Mods::NONE);
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(
        screen.actions("open"),
        [json!({"type":"open", "key":"two"})]
    );
    screen.update(json!({"active":"two"}));
    screen.key(
        Key::Command('f'),
        Mods {
            shift: true,
            ..CTRL
        },
    );
    screen.key(Key::Command('p'), CTRL);
    assert_eq!(
        screen.actions("tool"),
        [json!({"type":"tool", "key":"two", "id":"file"})]
    );
    screen.click("tools");
    screen.ui.update(Workspace::navigate_back);
    screen.ui.frame(1. / 60.);
    assert!(screen.actions("back").is_empty());
    screen.ui.update(Workspace::navigate_back);
    assert_eq!(
        screen.actions("back"),
        [json!({"type":"back", "key":"two"})]
    );
}

#[test]
fn a_new_question_never_claims_a_keystroke_from_the_composer() {
    for typed in ["", "작업 중"] {
        for input in [false, true] {
            let mut screen = Screen::new(json!({}));
            screen.click("composer");
            if !typed.is_empty() {
                screen.commit(typed);
            }
            let mut q = json!({"id":"q", "title":"Allow?", "text":"Check", "escapeCancels":true,
                "choices":[{"id":"allow","label":"Allow"},{"id":"cancel","label":"Cancel"}]});
            if input {
                q["input"] = json!({"placeholder":"Answer","submit":"Confirm","prefill":"yes","enterSubmits":true});
            }
            screen.update(json!({"question":q}));
            screen.key(Key::Enter, Mods::NONE);
            assert!(screen.actions("answer").is_empty());
            if !typed.is_empty() {
                assert_eq!(screen.actions("send")[0]["text"], typed);
            }
        }
    }
}

#[test]
fn pressing_an_option_across_request_replacement_does_not_answer_the_new_request() {
    for next_id in ["same", "other"] {
        let request = |id: &str, choice: &str| {
            json!({"question":{"id":id,"title":"Review","text":"",
            "choices":[{"id":choice,"label":choice}]}})
        };
        let mut screen = Screen::new(request("same", "Deny"));
        let (x, y) = screen.ui.find("answer-0").unwrap();
        screen.ui.pointer_down(x, y);
        screen.ui.frame(1. / 60.);
        screen.update(request(next_id, "Allow"));
        screen.ui.pointer_up(x, y);
        screen.ui.frame(1. / 60.);
        assert!(screen.actions("answer").is_empty());
        screen.click("answer-0");
        assert_eq!(
            screen.actions("answer"),
            [json!({"type":"answer","id":next_id,"choice":"Allow","key":"one"})]
        );
    }
}

#[test]
fn a_delivered_choice_can_advance_to_another_step_but_not_repeat_on_relabel() {
    let step = |id: &str, label: &str| {
        json!({"question":{"id":"review","title":"Check","text":"",
        "choices":[{"id":id,"label":label}]}})
    };
    let mut screen = Screen::new(step("details", "Details"));
    screen.click("answer-0");
    screen.update(step("details", "Loading"));
    screen.click("answer-0");
    screen.update(step("decline", "Decline"));
    screen.click("answer-0");
    let actions = screen.actions("answer");
    assert_eq!(
        actions.iter().map(|a| &a["choice"]).collect::<Vec<_>>(),
        ["details", "decline"]
    );
}

#[test]
fn explanatory_updates_preserve_answers_and_field_focus() {
    for form in [false, true] {
        let mut request = json!({"id":"q", "title":"Task", "text":"First", "choices":[]});
        let field = if form {
            request["ask"] =
                json!({"form":true,"questions":[{"id":"name","question":"Name","options":[]}]});
            "ask-other-0"
        } else {
            request["input"] = json!({"placeholder":"Name","submit":"Submit","enterSubmits":true});
            "answer-input"
        };
        let mut screen = Screen::new(json!({"question":request}));
        screen.click(field);
        screen.commit("편집");
        request["title"] = json!("Updated title");
        request["text"] = json!("New explanation");
        screen.update(json!({"question":request}));
        screen.commit(" 유지");
        screen.click("submit-answer");
        let submitted = screen.actions("answer").pop().unwrap();
        assert_eq!(
            if form {
                &submitted["answers"][0]["custom"]
            } else {
                &submitted["text"]
            },
            "편집 유지"
        );
        request["text"] = json!("Sending");
        screen.update(json!({"question":request}));
        screen.click("submit-answer");
        assert_eq!(screen.actions("answer").len(), 1);
    }
}

#[test]
fn switching_before_a_receipt_never_offers_a_successful_or_pending_send_for_recovery() {
    for delivered in [true, false] {
        let mut screen = Screen::new(json!({"outbox":[],"draft":"first"}));
        screen.click("composer");
        screen.key(Key::Enter, Mods::NONE);
        let saved = screen.actions("reserve").pop().unwrap();
        screen.update(json!({"active":"two","outbox":[]}));
        screen.update(json!({"outbox":[]}));
        screen
            .ui
            .update(|s, _| assert!(s.recoverable().next().is_none()));
        screen.update(json!({"active":"two","outbox":[],"delivery":{"ticket":saved["ticket"],"ok":delivered}}));
        screen.update(json!({"outbox":[]}));
        screen.ui.update(|s, _| {
            assert_eq!(
                s.recoverable().next().map(|r| r.text.as_str()),
                if delivered { None } else { Some("first") }
            )
        });
        assert_eq!(screen.actions("send").len(), 1);
    }
}

#[test]
fn unjournalled_rejection_survives_a_session_switch_without_exposure_or_replay() {
    let mut screen = Screen::new(json!({"outbox":[],"draft":"original"}));
    screen.click("composer");
    screen.key(Key::Enter, Mods::NONE);
    let saved = screen.actions("reserve").pop().unwrap();
    screen.commit("second");
    screen.update(json!({"outbox":[],"delivery":{"ticket":saved["ticket"],"ok":false}}));
    screen.update(json!({"active":"two","outbox":[]}));
    screen
        .ui
        .update(|s, _| assert!(s.recoverable().next().is_none()));
    screen.update(json!({"active":"one","draft":"second"}));
    screen
        .ui
        .update(|s, _| assert!(s.recoverable().next().is_none()));
    screen.update(json!({"outbox":[],"draft":"second"}));
    screen.ui.update(|s, _| {
        assert_eq!(s.recoverable().next().unwrap().text, "original");
        assert_eq!(s.editor.text, "second");
    });
    screen.update(json!({"outbox":[],"draftPatch":{"before":"second","after":""}}));
    screen.click("recall-0");
    screen
        .ui
        .update(|s, _| assert_eq!(s.editor.text, "original"));
    assert_eq!(screen.actions("send").len(), 1);
}

#[test]
fn visible_choice_cannot_answer_twice_or_redirect_after_a_switch() {
    let permission = json!({"id":"q1", "title":"확인", "text":"계속할까요?", "choices":[{"id":"no","label":"아니요"}]});
    let mut screen = Screen::new(json!({"question":permission}));
    screen.click("answer-0");
    screen.click("answer-0");
    assert_eq!(
        screen.actions("answer"),
        [json!({"type":"answer", "key":"one", "id":"q1", "choice":"no"})]
    );
    screen.update(json!({"active":"two"}));
    assert!(screen.ui.find("answer-0").is_none());
}

#[test]
fn streamed_tail_preserves_the_visible_search_index_and_is_never_used_across_sessions() {
    let mut screen = Screen::new(json!({"messages":[
        {"id":"a","role":"user","text":"trace start"},
        {"id":"b","role":"assistant","text":"waiting"}
    ]}));
    screen.key(Key::Command('f'), CTRL);
    screen.commit("trace");
    screen.update(json!({"sessions":[],"keepSessions":true,"keepMessages":1,
        "messages":[{"id":"b","role":"assistant","text":"trace done"}]}));
    screen.ui.update(|s, _| assert_eq!(s.matches, [0, 1]));
    screen.update(json!({"active":"two","keepMessages":1,"messages":[]}));
    screen.ui.update(|s, _| s.back());
    assert_eq!(screen.actions("back"), [json!({"type":"back","key":"one"})]);
    screen.update(json!({"active":"two","messages":[]}));
    screen.ui.update(|s, _| s.back());
    assert_eq!(screen.actions("back").last().unwrap()["key"], "two");
}

#[test]
fn switching_conversations_keeps_the_list_filter_and_tools_but_never_messages() {
    let mut screen = Screen::new(json!({"active":null}));
    screen.click("filter");
    screen.commit("home");
    screen.update(json!({"active":"two","sessions":[],"keepSessions":true,"tools":[],"keepTools":true,
        "messages":[{"id":"b","role":"user","text":"second"}]}));
    screen.ui.update(|s, _| {
        assert_eq!(s.data.key(), "two");
        assert_eq!(s.selected, Some(1));
        assert_eq!(s.rows, [0, 1]);
        assert_eq!(s.search.text, "home");
        assert_eq!(s.data.tools.len(), 2);
        assert_eq!(s.data.messages[0].text, "second");
    });
    // An unlisted conversation has no selected row.
    screen.update(json!({"active":"draft","sessions":[],"keepSessions":true}));
    screen.ui.update(|s, _| assert_eq!((s.selected, s.data.sessions.len()), (None, 2)));
    // Contradictory or cross-conversation deltas leave the last good frame.
    for change in [
        json!({"active":"one","keepSessions":true}),
        json!({"active":"one","keepTools":true}),
        json!({"active":"one","sessions":[],"keepSessions":true,"keepMessages":1}),
    ] {
        screen.update(change);
        screen.ui.update(|s, _| {
            assert_eq!(s.data.key(), "draft");
            assert!(s.notice.take().is_some());
        });
    }
    // A list that did change is indexed again during the switch.
    screen.update(json!({"active":"new","sessions":[
        {"key":"new","title":"Home plan"}, {"key":"x","title":"Other"}]}));
    screen.ui.update(|s, _| {
        assert_eq!(s.selected, Some(0));
        assert_eq!(s.rows, [0]);
    });
}

#[test]
fn project_fold_is_per_host_and_filter_can_reveal_matches() {
    let mut screen = Screen::new(json!({"active":null, "sessions":[
        {"key":"a","title":"Alpha","host":"A","project":"Shared"},
        {"key":"b","title":"Beta","host":"B","project":"Shared","waiting":true},
        {"key":"c","title":"Charlie","host":"A","project":"Shared"}
    ]}));
    screen.ui.update(|s, _| assert_eq!(s.rows, [1, 0, 2]));
    screen.click("group-projects");
    screen.click("project-0");
    screen.ui.update(|s, _| assert_eq!(s.rows, [1]));
    screen.click("filter");
    screen.commit("char");
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(screen.actions("open"), [json!({"type":"open","key":"c"})]);
}

#[test]
fn inspector_picker_and_keys_dispatch_only_enabled_choices_in_this_conversation() {
    let mut screen = Screen::new(
        json!({"inspector":[{"title":"Model","rows":[{"label":"Current","tool":"pick"}]}],
        "tools":[{"id":"pick","label":"Choose model","place":"inspector"},
            {"group":"pick","id":"disabled","label":"Alpha","disabled":true},
            {"group":"pick","id":"a","label":"Alpha","chosen":true},
            {"group":"pick","id":"b","label":"Beta"},
            {"id":"next","label":"Next","shortcut":"Ctrl+Tab"},
            {"id":"previous","label":"Back","shortcut":"Ctrl+Shift+Tab"}]}),
    );
    screen.click("toggle-info");
    screen.click("reading-0-0");
    screen.key(Key::Down, Mods::NONE);
    screen.key(Key::Enter, Mods::NONE);
    screen.key(Key::Tab, CTRL);
    screen.key(
        Key::Tab,
        Mods {
            shift: true,
            ..CTRL
        },
    );
    screen.key(Key::Command('k'), CTRL);
    screen.commit("choose model");
    screen.key(Key::Enter, Mods::NONE);
    screen.commit("alpha");
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(
        screen
            .actions("tool")
            .iter()
            .map(|a| a["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["b", "next", "previous", "a"]
    );
}

#[test]
fn automatic_notices_expand_for_search_but_never_become_questions() {
    let mut screen = Screen::new(json!({"messages":[
        {"id":"a","role":"user","text":"Please check"},
        {"id":"b","role":"system","text":"Check the previous command first","foldPreview":"Restart"},
        {"id":"c","role":"system","text":"Update failed"}
    ]}));
    assert!(screen.ui.find("question-jump-0").is_none());
    screen.ui.update(|s, _| {
        assert!(s.folded(1));
        assert!(!s.folded(2));
    });
    screen.click("toggle");
    screen.ui.update(|s, _| assert!(!s.folded(1)));
    screen.click("toggle");
    screen.ui.update(|s, _| assert!(s.folded(1)));
    screen.key(Key::Command('f'), CTRL);
    screen.commit("previous command");
    screen.ui.update(|s, _| {
        assert_eq!(s.matches, [1]);
        assert!(!s.folded(1));
    });
}

#[test]
fn question_rail_tracks_user_rows_across_stream_updates_and_session_change() {
    let mut screen = Screen::new(json!({"messages":[
        {"id":"a","role":"user","text":"질문 하나"},
        {"id":"b","role":"assistant","text":"답변"},
        {"id":"c","role":"user","text":"질문 둘"}
    ]}));
    screen.click("question-jump-0");
    screen.key(Key::End, Mods::NONE);
    screen.key(Key::Enter, Mods::NONE);
    screen.ui.update(|s, _| assert!(s.expanded.contains(&2)));
    screen.update(json!({"tools":[],"keepTools":true,"keepMessages":2,
        "messages":[{"id":"d","role":"assistant","text":"수정"}]}));
    assert!(screen.ui.find("question-jump-0").is_none());
    screen.key(Key::Command('p'), CTRL);
    assert_eq!(
        screen.actions("tool"),
        [json!({"type":"tool","id":"file","key":"one"})]
    );
    screen.update(json!({"active":"two","tools":[]}));
    screen.key(Key::Command('p'), CTRL);
    assert_eq!(screen.actions("tool").len(), 1);
}

#[test]
fn command_search_never_dispatches_an_old_result_for_a_new_query() {
    let mut screen = Screen::new(json!({"canSearch":true}));
    screen.key(Key::Command('k'), CTRL);
    screen.commit("보고서");
    assert_eq!(
        screen.actions("search"),
        [json!({"type":"search", "key":"one", "query":"보고서"})]
    );
    screen.update(json!({"canSearch":true,"tools":[
        {"id":"old","label":"보고서","searchQuery":"보고"},
        {"id":"current","label":"업무 현황","searchQuery":"보고서"}]}));
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(
        screen.actions("tool"),
        [json!({"type":"tool","key":"one","id":"current"})]
    );
}

#[test]
fn offline_recovery_requires_a_current_command_and_keeps_the_draft() {
    let mut screen = Screen::new(json!({
        "draft":"전송 전", "error":"Process exited", "recovery":{"label":"재연결","tool":"connect"},
        "tools":[{"id":"connect","label":"재연결"}]
    }));
    screen.click("notice-recover");
    assert_eq!(
        screen.actions("tool"),
        [json!({"type":"tool","key":"one","id":"connect"})]
    );
    screen.update(json!({
        "error":"Offline", "recovery":{"label":"재연결","tool":"connect"},
        "tools":[{"id":"connect","label":"재연결","disabled":true}]
    }));
    assert!(screen.ui.find("notice-recover").is_none());
    screen.click("notice-refresh");
    assert_eq!(
        screen.actions("reload"),
        [json!({"type":"reload","key":"one"})]
    );
    screen
        .ui
        .update(|s, _| assert_eq!(s.editor.text, "전송 전"));
    assert!(screen.actions("send").is_empty());
}

#[test]
fn composer_suggestions_follow_the_caret_and_never_send_on_accept() {
    let mut screen = Screen::new(json!({"canComplete":true}));
    screen.click("composer");
    screen.commit("근거 🦀 @\"my ");
    let request = screen.actions("complete").pop().unwrap();
    assert_eq!(request["kind"], "file");
    assert_eq!(request["query"], "my ");
    assert_eq!(request["start"], 6);
    screen.commit("f");
    let newer = screen.actions("complete").pop().unwrap();
    screen.update(json!({"canComplete":true,"completion":{"ticket":request["ticket"],"items":[{"label":"old","insert":"wrong"}]}}));
    screen.key(Key::Enter, Mods::NONE);
    assert!(screen.actions("send").is_empty());
    screen.update(
        json!({"canComplete":true,"completion":{"ticket":newer["ticket"],"items":[
            {"label":"my files","insert":"@\"my files/\"","cursor":11}
        ]}}),
    );
    screen.key(Key::Tab, Mods::NONE);
    let nested = screen.actions("complete").pop().unwrap();
    assert_eq!(nested["query"], "my files/");
    assert_eq!(nested["end"], 18);
    screen.update(
        json!({"canComplete":true,"completion":{"ticket":nested["ticket"],"items":[
            {"label":"sample","insert":"@\"my files/sample.md\" "}
        ]}}),
    );
    screen.click("suggestion-0");
    assert_eq!(
        screen.actions("draft").last().unwrap()["text"],
        "근거 🦀 @\"my files/sample.md\" "
    );
    assert!(screen.actions("send").is_empty());
}

#[test]
fn file_retry_keeps_the_current_token_and_never_submits_a_failed_lookup() {
    let mut screen = Screen::new(json!({"canComplete":true}));
    screen.click("composer");
    screen.commit("근거 @\"my file");
    let mut request = screen.actions("complete").pop().unwrap();
    for keyboard in [true, false] {
        screen.update(json!({"canComplete":true,"completion":{
            "ticket":request["ticket"],"items":[],"notice":"Search failed","retry":true
        }}));
        if keyboard {
            screen.key(Key::Enter, Mods::NONE);
        } else {
            screen.click("retry-suggestions");
        }
        let next = screen.actions("complete").pop().unwrap();
        assert_ne!(next["ticket"], request["ticket"]);
        assert_eq!(next["query"], "my file");
        assert_eq!(next["quoted"], true);
        request = next;
    }
    screen.update(
        json!({"canComplete":true,"completion":{"ticket":request["ticket"],"items":[
            {"label":"my file.md","insert":"@\"my file.md\" "}
        ]}}),
    );
    screen.key(Key::Tab, Mods::NONE);
    assert_eq!(
        screen.actions("draft").last().unwrap()["text"],
        "근거 @\"my file.md\" "
    );
    assert!(screen.actions("send").is_empty());
}

#[test]
fn failed_saved_prompt_lookup_retries_without_sending_or_saving() {
    let mut screen = Screen::new(json!({"canComplete":true}));
    screen.click("composer");
    screen.commit("검토 //review");
    let first = screen.actions("complete").pop().unwrap();
    screen.update(json!({"canComplete":true,"completion":{
        "ticket":first["ticket"],"items":[],"notice":"Loading failed","retry":true
    }}));
    screen.key(Key::Enter, Mods::NONE);
    let retry = screen.actions("complete").pop().unwrap();
    assert_ne!(first["ticket"], retry["ticket"]);
    assert_eq!(retry["kind"], "prompt");
    assert_eq!(retry["query"], "review");
    assert!(screen.actions("send").is_empty());
    assert!(screen.actions("pick").is_empty());
    screen
        .ui
        .update(|s, _| assert_eq!(s.editor.text, "검토 //review"));
}

#[test]
fn escape_dismisses_only_the_active_file_query_before_stopping_a_run() {
    let mut screen = Screen::new(json!({"canComplete":true,"running":true,"escapeStops":true}));
    screen.click("composer");
    screen.commit("@ma");
    screen.commit("in");
    let request = screen.actions("complete").pop().unwrap();
    screen.key(Key::Escape, Mods::NONE);
    assert_eq!(
        screen.actions("dismissFiles"),
        [json!({"type":"dismissFiles","key":"one","ticket":request["ticket"]})]
    );
    assert!(screen.actions("stop").is_empty());
    screen.ui.update(|s, _| assert_eq!(s.editor.text, "@main"));
}

#[test]
fn picker_keys_precede_stop_and_recall_is_not_a_resend() {
    let mut screen = Screen::new(json!({"canComplete":true}));
    screen.click("composer");
    screen.key(Key::Up, Mods::NONE);
    let history = screen.actions("complete").pop().unwrap();
    assert_eq!(history["kind"], "history");
    screen.update(
        json!({"canComplete":true,"completion":{"ticket":history["ticket"],"items":[
        {"label":"Old","insert":"older"},{"label":"Latest","insert":"/last"}]}}),
    );
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(screen.actions("draft").last().unwrap()["text"], "/last");
    assert!(screen.actions("send").is_empty());
    screen.commit("s");
    let slash = screen.actions("complete").pop().unwrap();
    assert_eq!(slash["query"], "lasts");
    screen.update(json!({"canComplete":true,"running":true,"escapeStops":true,"completion":{"ticket":slash["ticket"],"items":[
        {"label":"/lasts","insert":"/lasts "}]}}));
    screen.key(Key::Escape, Mods::NONE);
    assert!(screen.actions("stop").is_empty());
    screen.key(Key::Escape, Mods::NONE);
    assert_eq!(screen.actions("stop"), [json!({"type":"stop","key":"one"})]);
}

#[test]
fn prompt_commands_require_deliberate_selection_and_match_the_session() {
    let mut screen = Screen::new(json!({"canComplete":true}));
    screen.click("composer");
    screen.commit("//one //two");
    let request = screen.actions("complete").pop().unwrap();
    assert_eq!(request["start"], 6);
    assert_eq!(request["query"], "two");
    let update = json!({"canComplete":true,"completion":{"ticket":request["ticket"],"items":[
        {"label":"Save","insert":"","command":"save"}]}});
    screen.update(update.clone());
    screen.key(Key::Enter, Mods::NONE);
    assert!(screen.actions("pick").is_empty());
    assert!(screen.actions("send").is_empty());
    screen.click("suggestion-0");
    assert_eq!(
        screen.actions("pick"),
        [json!({"type":"pick","key":"one","ticket":request["ticket"],"command":"save"})]
    );
    screen.update(json!({"active":"two","canComplete":true,"completion":update["completion"]}));
    assert!(screen.ui.find("suggestion-0").is_none());
}

#[test]
fn answers_stay_separate_from_the_draft_and_attachments_are_bound_at_send() {
    let mut screen = Screen::new(
        json!({"draft":"초안","question":{"id":"q","title":"경로","text":"","choices":[],
        "input":{"placeholder":"답변","submit":"확인"}}}),
    );
    screen.click("answer-input");
    screen.commit("내 답변");
    screen.key(Key::Enter, Mods::NONE);
    assert!(screen.actions("answer").is_empty());
    assert!(screen.actions("send").is_empty());
    screen.click("submit-answer");
    assert_eq!(
        screen.actions("answer"),
        [json!({"type":"answer","key":"one","id":"q","choice":"input","text":"내 답변"})]
    );
    screen.update(json!({"attachments":[{"id":"pending","label":"sample.md","pending":true,"removable":true}]}));
    screen.click("send");
    assert!(screen.actions("send").is_empty());
    screen.click("remove-attachment-0");
    assert_eq!(
        screen.actions("removeAttachment"),
        [json!({"type":"removeAttachment","key":"one","id":"pending"})]
    );
    screen.update(json!({"attachments":[{"id":"done","label":"other.md"}]}));
    screen.click("send");
    let sent = screen.actions("send").pop().unwrap();
    assert_eq!(sent["text"], "초안");
    assert_eq!(sent["attachmentIds"], json!(["done"]));
}

#[test]
fn ask_requires_every_field_and_preserves_typed_multi_answers_across_a_retry() {
    let q = json!({"id":"q","title":"Review","text":"","choices":[{"id":"cancel","label":"Cancel"}],
    "ask":{"timed":true,"questions":[
        {"id":"single","question":"Color","recommended":0,"options":[{"label":"Blue"},{"label":"Green"}]},
        {"id":"many","question":"Devices","multi":true,"options":[{"label":"Phone"},{"label":"PC"}]}
    ]}});
    let mut screen = Screen::new(json!({"question":q,"draft":"남은 초안"}));
    screen.ui.update(|s, _| s.answer("q", "submit"));
    assert!(screen.actions("answer").is_empty());
    screen.click("ask-other-0");
    screen.commit("노랑");
    screen.ui.update(|s, _| {
        s.choose_answer("q", 1, 1);
        s.choose_answer("q", 1, 0);
        s.choose_answer("q", 1, 1);
        s.answers[1].other.insert("Tablet");
    });
    screen.ui.frame(1. / 60.);
    screen.key(Key::Enter, CTRL);
    screen.key(Key::Enter, CTRL);
    let sent = json!({"type":"answer","key":"one","id":"q","choice":"submit","answers":[
        {"id":"single","custom":"노랑","selected":[]},{"id":"many","selected":[0],"custom":"Tablet"}
    ]});
    let events = screen.actions("answer");
    assert!(
        events
            .iter()
            .any(|event| event["choice"] == "activity" && event.get("answers").is_none())
    );
    assert_eq!(
        events
            .iter()
            .filter(|v| v["choice"] == "submit")
            .collect::<Vec<_>>(),
        [&sent]
    );
    screen.update(json!({"question":q,"error":"Connection interrupted"}));
    screen.ui.update(|s, _| s.answer("q", "submit"));
    assert_eq!(screen.actions("answer").last(), Some(&sent));
    screen.update(json!({"active":"two","question":q}));
    screen.ui.update(|s, _| s.answer("q", "submit"));
    assert_eq!(
        screen
            .actions("answer")
            .iter()
            .filter(|v| v["choice"] == "submit")
            .count(),
        2
    );
    assert!(screen.actions("send").is_empty());
}

#[test]
fn ordered_form_edits_preserve_optional_blanks_disabled_defaults_and_raw_text() {
    let q = json!({"id":"form","title":"Options","text":"","choices":[],
    "ask":{"timed":true,"form":true,"questions":[
        {"id":"one","question":"Color","other":false,"select":true,"initial":[0],
            "options":[{"label":"Locked","disabled":true},{"label":"Green"},{"label":"Red"}]},
        {"id":"two","question":"Size","required":false,"initial":[1],"options":[{"label":"L"},{"label":"S"}]},
        {"id":"three","question":"Devices","multi":true,"initial":[1],"options":[{"label":"PC"},{"label":"Tablet","disabled":true},{"label":"Phone"}]},
        {"id":"four","question":"Notes","options":[],"other":false,"multiline":true,"prefill":"  가\n나  "},
        {"id":"five","question":"Empty","options":[],"other":false,"required":false}
    ]}});
    let mut screen = Screen::new(json!({"question":q,"draft":"preserved"}));
    assert!(screen.ui.find("ask-other-0").is_none());
    screen.ui.update(|s, _| {
        s.choose_answer("form", 0, 0);
        s.answer("form", "submit");
    });
    assert!(screen.actions("answer").is_empty());
    screen.click("ask-option-0-1");
    screen.key(Key::Up, Mods::NONE);
    screen.ui.update(|s, _| {
        s.clear_choice("form", 1);
        s.choose_answer("form", 2, 1);
        s.choose_answer("form", 2, 2);
        s.choose_answer("form", 2, 0);
        s.answers[2].other.insert("  기타  ");
    });
    screen.ui.frame(1. / 60.);
    let rows = json!([
        {"id":"one","selected":[2]},
        {"id":"two","selected":[]},
        {"id":"three","selected":[0,1,2],"custom":"기타"},
        {"id":"four","selected":[],"custom":"  가\n나  "},
        {"id":"five","selected":[],"custom":""}
    ]);
    let snapshots = screen.actions("answer");
    assert!(snapshots.iter().all(|a| a["choice"] == "activity"));
    assert_eq!(snapshots.last().unwrap()["answers"], rows);
    screen.update(json!({"question":q}));
    screen.ui.update(|s, _| {
        s.answer("form", "submit");
        s.answer("form", "submit");
    });
    let events = screen.actions("answer");
    assert_eq!(
        events
            .iter()
            .filter(|a| a["choice"] == "submit")
            .collect::<Vec<_>>(),
        [&json!({"type":"answer","key":"one","id":"form","choice":"submit","answers":rows})]
    );
    assert!(screen.actions("send").is_empty());
    assert!(screen.actions("draft").is_empty());
}

#[test]
fn timed_multiline_form_snapshots_wait_for_the_committed_ime_value() {
    let mut screen = Screen::new(
        json!({"question":{"id":"q","title":"Input","text":"","choices":[],
        "ask":{"timed":true,"form":true,"questions":[{"id":"field","question":"Text","options":[],"multiline":true}]}}}),
    );
    screen.click("ask-other-0");
    screen.ui.ime(Ime::Preedit("ㅎ".into(), None, vec![]));
    screen.key(Key::Enter, CTRL);
    assert!(screen.actions("answer").is_empty());
    screen.commit("한글");
    screen.key(Key::Enter, Mods::NONE);
    screen.commit(" 새 줄 ");
    let events = screen.actions("answer");
    assert!(events.iter().all(|a| a["choice"] == "activity"));
    assert_eq!(
        events.last().unwrap()["answers"][0]["custom"],
        "한글\n 새 줄 "
    );
    screen.key(Key::Enter, CTRL);
    assert_eq!(screen.actions("answer").last().unwrap()["choice"], "submit");
}

#[test]
fn input_guard_handles_prefill_cancel_and_explicit_empty_submission() {
    let mut screen = Screen::new(json!({"draft":"keep"}));
    let mut q = json!({"id":"i","title":"Value","text":"","choices":[{"id":"cancel","label":"Cancel"}],
        "input":{"placeholder":"Value","submit":"OK","enterSubmits":true,"allowEmpty":true,"prefill":"origin"},
        "escapeCancels":true});
    screen.update(json!({"question":q}));
    screen.click("answer-input");
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(screen.actions("answer")[0]["text"], "origin");
    q["id"] = json!("empty");
    q["input"]["prefill"] = json!("");
    screen.update(json!({"question":q}));
    screen.click("answer-input");
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(screen.actions("answer")[1]["text"], "");
    q["id"] = json!("cancel");
    screen.update(json!({"question":q}));
    screen.click("answer-input");
    screen.key(Key::Escape, Mods::NONE);
    assert_eq!(screen.actions("answer")[2]["choice"], "cancel");
    assert!(screen.actions("send").is_empty());
}

#[test]
fn quick_switch_wraps_across_virtual_rows_and_skips_disabled_commands() {
    let sessions = (0..3000)
        .map(|i| json!({"key":format!("id{i}"),"title":format!("match {i}")}))
        .collect::<Vec<_>>();
    let mut screen = Screen::new(
        json!({"sessions":sessions,"tools":[{"id":"blocked","label":"match","disabled":true}]}),
    );
    screen.key(Key::Command('k'), CTRL);
    screen.commit("match");
    screen.key(Key::Up, Mods::NONE);
    screen.key(Key::Enter, Mods::NONE);
    assert_eq!(
        screen.actions("open"),
        [json!({"type":"open","key":"id2999"})]
    );
    assert!(screen.actions("tool").is_empty());
}

view!(chat_input [] |ui| {
    ui.element("div", "", "composerRootRef", |ui| {
        ui.attr("data-chat-composer", "");
        ui.widget("chatInput");
    });
});

view!(turn_inspector [] |ui| {
    ui.provider("toolCallRevealContextProvider", |ui| {
        ui.provider("answerStatusContextProvider", |ui| {
            ui.widget("turnInspector");
        });
    });
});

view!(chat_error [] |ui| {
    ui.element("div", "flex h-full items-center justify-center text-red-400", "", |ui| {
        ui.value("error");
    });
});

view!(chat [
    transition_busy,
    is_drag_over,
    session_busy,
    extension_custom_ui,
    is_empty_new,
    transcript_replacement,
    message_cwd,
    composer_start_place,
    on_open_session_list,
    jump_missing,
    detached,
    stream_state_is_streaming,
    stream_state_streaming_message,
    live_answer_blocks,
    live_summary,
    show_interrupted,
    auto_follow_paused,
    extension_dialog,
    inbox_questions,
    todo_phases,
    keyboard_compact,
    turn_inspector_folded,
    turn_inspector_target,
    shown_summary,
    shown_turn_defined,
    historical,
    run_activity
] |ui| {
    ui.element("div", "chat-window relative flex h-full min-w-0 flex-col overflow-hidden", "chatWindow", |ui| {
        if transition_busy {
            ui.element("div", "absolute inset-0 z-40 cursor-wait", "", |ui| {
                ui.element("div", "absolute right-3 top-3 bg-bg-raised px-3 py-2 text-sm text-text-muted shadow-sm", "", |ui| {
                    ui.attr("role", "status");
                    ui.label("chat.loadingSession");
                });
            });
        } else { ui.skip(); }
        if is_drag_over && !session_busy {
            ui.element("div", "pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center", "dragTarget", |ui| {
                ui.element("span", "px-3 py-1 text-sm font-medium", "dragLabel", |ui| {
                    ui.label("chat.attachFile");
                });
            });
        } else { ui.skip(); }
        if extension_custom_ui {
            ui.widget("extensionCustomPanel");
        } else { ui.skip(); }
        if is_empty_new && !transcript_replacement {
            ui.element("div", "flex flex-1 flex-col items-center overflow-y-auto px-4", "", |ui| {
                ui.element("div", "chat-empty-start my-auto w-full max-w-[var(--reading-measure)] py-8", "", |ui| {
                    ui.element("div", "chat-start-heading", "", |ui| {
                        ui.widget("ompWordmark");
                        ui.element("div", "chat-start-versions", "", |ui| {
                            ui.element("span", "", "webVersion", |ui| {
                                ui.text("web ");
                                ui.element("span", "", "webVersionNumber", |ui| {
                                    ui.text("v");
                                    ui.value("webVersionText");
                                });
                            });
                            ui.element("span", "", "webVersion", |ui| {
                                ui.text("omp ");
                                ui.element("span", "", "webVersionNumber", |ui| {
                                    ui.text("v");
                                    ui.value("ompVersionText");
                                });
                            });
                        });
                    });
                    if message_cwd && !composer_start_place {
                        ui.element("section", "empty-workspace-context", "emptyWorkspaceContext", |ui| {
                            ui.element("div", "empty-workspace-context-text", "", |ui| {
                                ui.element("span", "empty-workspace-context-kicker", "", |ui| {
                                    ui.label("chat.emptyProjectLabel");
                                });
                                ui.element("strong", "", "", |ui| {
                                    ui.value("getFileName");
                                });
                                ui.element("code", "", "code", |ui| {
                                    ui.value("messageCwd");
                                });
                                ui.element("p", "", "", |ui| {
                                    ui.label("chat.emptyProjectHint");
                                });
                            });
                            if on_open_session_list {
                                ui.element("button", "empty-workspace-context-action", "emptyWorkspaceContextAction", |ui| {
                                    ui.attr("type", "button");
                                    ui.label("chat.openSessionList");
                                });
                            } else { ui.skip(); }
                        });
                    } else { ui.skip(); }
                    ui.widget("noticeShelf");
                });
            });
        } else {
            ui.element("fragment", "", "", |ui| {
                if transcript_replacement {
                    ui.element("div", "min-h-0 min-w-0 flex-1 overflow-hidden", "", |ui| {
                        ui.value("transcriptReplacement");
                    });
                } else { ui.skip(); }
                ui.element("div", "relative min-w-0 flex-1 overflow-hidden", "historyRegion", |ui| {
                    ui.element("div", "", "findRegion", |ui| {
                        ui.element("div", "chat-column-cap", "chatColumnCap", |ui| {
                            ui.widget("chatSearchBar");
                            if jump_missing {
                                ui.element("div", "chat-jump-missing", "", |ui| {
                                    ui.attr("role", "status");
                                    ui.label("chat.jumpMissing");
                                });
                            } else { ui.skip(); }
                            ui.widget("noticeShelf2");
                        });
                    });
                    ui.element("div", "chat-session-scroll relative min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 [scrollbar-width:none]", "chatSessionScroll", |ui| {
                        ui.element("div", "", "history", |ui| {
                            ui.element("div", "chat-column-cap", "chatColumnCap2", |ui| {
                                ui.widget("extensionWidgets");
                                ui.provider("toolCallRevealContextProvider", |ui| {
                                    ui.provider("answerStatusContextProvider", |ui| {
                                        ui.provider("turnSelectionContextProvider", |ui| {
                                            ui.provider("inlineUtterancesProvider", |ui| {
                                                ui.widget("historicalTranscript");
                                            });
                                            if ((!detached && stream_state_is_streaming) && stream_state_streaming_message) && live_answer_blocks {
                                                ui.widget("messageView");
                                            } else { ui.skip(); }
                                            if !detached && live_summary {
                                                ui.widget("turnStreamRow");
                                            } else { ui.skip(); }
                                        });
                                    });
                                });
                                if show_interrupted {
                                    ui.widget("interruptedRunNotice");
                                } else { ui.skip(); }
                                ui.empty("div", "", "messagesEndRef");
                            });
                        });
                    });
                    ui.widget("questionRail");
                    if (session_busy && auto_follow_paused) || detached {
                        ui.element("button", "", "returnToLatest", |ui| {
                            ui.attr("type", "button");
                            ui.value("icon");
                            ui.label("chat.jumpToBottom");
                        });
                    } else { ui.skip(); }
                });
            });
        }
        ui.element("div", "relative chat-composer-dock flex min-h-0 flex-col", "composerDock", |ui| {
            if extension_dialog {
                ui.element("div", "", "dialogRegion", |ui| {
                    ui.element("div", "chat-column-cap", "chatColumnCap3", |ui| {
                        ui.widget("extensionDialog");
                    });
                });
            } else { ui.skip(); }
            ui.element("div", "min-h-0 overflow-y-auto", "widgets", |ui| {
                ui.element("div", "chat-column-cap", "chatColumnCap3", |ui| {
                    if inbox_questions {
                        ui.widget("questionInbox");
                    } else { ui.skip(); }
                    ui.widget("goalBar");
                    ui.widget("extensionWidgets2");
                    if todo_phases && !keyboard_compact {
                        ui.widget("todoStrip");
                    } else { ui.skip(); }
                });
            });
            if ((((turn_inspector_folded && !turn_inspector_target) && shown_summary) && shown_turn_defined) && historical) && !keyboard_compact {
                ui.element("div", "turn-peek-dock", "turnPeekDock", |ui| {
                    ui.element("div", "chat-column-cap", "", |ui| {
                        ui.provider("answerStatusContextProvider", |ui| {
                            ui.widget("turnPeek");
                        });
                    });
                });
            } else { ui.skip(); }
            if run_activity {
                ui.element("div", "flex-none", "runStatus", |ui| {
                    ui.element("div", "chat-column-cap", "chatColumnCap3", |ui| {
                        ui.widget("runStatusBar");
                    });
                });
            } else { ui.skip(); }
            ui.value("chatInputElement");
            ui.widget("extensionStatusBar");
        });
        ui.value("turnInspectorPortal");
    });
});

view!(find_bar [] |ui| {
    ui.element("div", "chat-find-bar", "chatFindBar", |ui| {
        ui.attr("role", "search");
        ui.attr("data-dismissible-layer", "");
        ui.element("input", "", "inputRef", |ui| {
            ui.attr("type", "search");
            ui.attr("autoComplete", "off");
        });
        ui.element("span", "chat-find-count", "", |ui| {
            ui.attr("aria-live", "polite");
            ui.value("status");
        });
        ui.element("button", "", "chatSearchPrevious", |ui| {
            ui.attr("type", "button");
            ui.value("previousIcon");
        });
        ui.element("button", "", "chatSearchNext", |ui| {
            ui.attr("type", "button");
            ui.value("nextIcon");
        });
        ui.element("button", "", "onClose", |ui| {
            ui.attr("type", "button");
            ui.value("closeIcon");
        });
    });
});

view!(question_rail [] |ui| {
    ui.element("nav", "question-rail", "questionRail", |ui| {
        ui.element("div", "question-rail-list", "questionRailList", |ui| {
            ui.element("div", "", "track", |ui| {
                ui.value("positionsRows");
            });
        });
    });
});

view!(question_tick [] |ui| {
    ui.element("button", "question-rail-tick", "questionRailTick", |ui| {
        ui.attr("type", "button");
        ui.element("span", "", "", |ui| {
            ui.attr("aria-hidden", "true");
        });
    });
});

view!(transcript [has_more, has_later] |ui| {
    ui.element("fragment", "", "", |ui| {
        if has_more {
            ui.element("div", "py-3 text-center text-xs text-text-muted", "earlier", |ui| {
                ui.value("chatLoadEarlier");
            });
        } else { ui.skip(); }
        ui.value("mainRows");
        if has_later {
            ui.element("div", "py-3 text-center text-xs text-text-muted", "later", |ui| {
                ui.value("chatLoadLater");
            });
        } else { ui.skip(); }
    });
});

view!(goal [paused] |ui| {
    ui.element("div", "", "goal", |ui| {
        ui.element("span", "", "label", |ui| {
            ui.label("chat.goalLabel");
        });
        ui.element("span", "", "title", |ui| {
            ui.value("goalObjective");
        });
        ui.element("span", "", "status", |ui| {
            if paused {
                ui.label("chat.goalPaused");
            } else {
                ui.value("goalStatus");
            }
        });
        ui.element("span", "", "status", |ui| {
            ui.value("budget");
        });
    });
});

view!(widgets [] |ui| {
    ui.element("div", "", "div", |ui| {
        ui.value("widgetsRows");
    });
});

view!(notices [] |ui| {
    ui.element("div", "", "div", |ui| {
        ui.value("noticesRows");
    });
});

view!(transcript_row [answer, user, flash, summary, saved, turn_ends] |ui| {
    ui.open("fragment", "", "row");
    let class = if flash { "chat-item chat-jump-flash" } else { "chat-item" };
    ui.open("div", class, "holder");
    if user && !answer { ui.attr("data-chat-question", ""); }
    ui.value(if answer { "answer" } else { "message" });
    ui.end();
    if answer {
        if summary { ui.widget("summary"); } else { ui.skip(); }
    }
    if saved { ui.widget("saved"); } else { ui.skip(); }
    if turn_ends { ui.widget("thread"); } else { ui.skip(); }
    ui.end();
});

view!(run_status [interactive, stage, elapsed, counts] |ui| {
    if interactive {
        ui.open("button", "run-status-bar", "open");
        ui.attr("type", "button");
    } else { ui.open("div", "run-status-bar", ""); }
    ui.open("span", "workbench-lamp", "lamp");
    ui.attr("aria-hidden", "true");
    ui.end();
    ui.open("span", "run-status-activity", "");
    ui.value("label");
    ui.end();
    if stage {
        ui.open("span", "run-status-stage", "");
        ui.value("stage");
        ui.end();
    } else { ui.skip(); }
    ui.open("span", "run-status-numbers", "");
    if elapsed { ui.widget("elapsed"); } else { ui.skip(); }
    if counts {
        if elapsed { ui.text(" · "); }
        ui.value("calls");
        ui.text(" · ");
        ui.value("files");
    }
    ui.end();
    if interactive { ui.value("icon"); }
    ui.end();
});

view!(composer_view [
    is_mobile,
    is_streaming,
    super_mode_applies,
    bash_mode,
    bash_excluded,
    super_mode,
    persistent,
    manual_persistent,
    attached_documents,
    codex_unavailable,
    not_codex,
    persistent_provider,
    codex,
    attached_documents_empty,
    has_persistent_text,
    model_options,
    current_name,
    model_error,
    on_model_change,
    current_reasoning_text,
    on_tool_preset_change,
    on_compact,
    controls_menu_open
] |ui| {
    ui.element("div", "chat-composer", "chatComposer", |ui| {
        ui.element("input", "", "fileInputRef", |ui| {
            ui.attr("type", "file");
        });
        ui.element("div", "chat-column-cap", "chatColumnCap", |ui| {
            ui.widget("composerNotices");
            ui.widget("attachmentTray");
            ui.element("div", "", "composerAnchorRef", |ui| {
                ui.widget("completionMenus");
                ui.value("startPlace");
                ui.value("usageBand");
                ui.element("div", "", "field", |ui| {
                    if is_mobile && is_streaming {
                        ui.value("attachButton");
                    } else { ui.skip(); }
                    ui.empty("textarea", "chat-composer-textarea", "chatComposerTextarea");
                    if is_streaming {
                        if is_mobile {
                            ui.skip();
                        } else {
                            ui.element("div", "", "desktopStreamActions", |ui| {
                                ui.value("streamActions");
                            });
                        }
                    } else {
                        ui.element("button", "chat-composer-send", "chatComposerSend", |ui| {
                            ui.value("sendIcon");
                            if is_mobile {
                                ui.skip();
                            } else {
                                if super_mode_applies {
                                    ui.label("chat.sendSuper");
                                } else {
                                    ui.label("chat.send");
                                }
                            }
                        });
                    }
                });
            });
            if bash_mode {
                ui.element("div", "text-xs px-2 py-1", "shellHint", |ui| {
                    ui.label("chat.shell");
                    ui.text(" · ");
                    if bash_excluded {
                        ui.label("chat.outputLocal");
                    } else {
                        ui.label("chat.outputModel");
                    }
                });
            } else { ui.skip(); }
            if super_mode {
                ui.element("div", "text-xs px-2 py-1", "superModeNotice", |ui| {
                    ui.attr("role", "status");
                    ui.element("div", "", "superModeStatus", |ui| {
                        if super_mode_applies {
                            ui.label("chat.superModeNotice");
                        } else {
                            if is_streaming {
                                ui.label("chat.superModeStreamingNotice");
                            } else {
                                ui.label("chat.superModeCommandNotice");
                            }
                        }
                        if super_mode_applies {
                            ui.element("div", "flex flex-wrap items-center gap-2 mt-1", "", |ui| {
                                ui.element("button", "", "persistentChip", |ui| {
                                    ui.attr("type", "button");
                                    ui.element("span", "", "", |ui| {
                                        ui.attr("aria-hidden", "true");
                                        ui.text("∞");
                                    });
                                    ui.label("chat.persistent");
                                    if persistent || manual_persistent {
                                        ui.element("span", "", "", |ui| {
                                            ui.attr("aria-hidden", "true");
                                            ui.text("✓");
                                        });
                                    } else { ui.skip(); }
                                });
                                ui.element("span", "", "infinity", |ui| {
                                    if attached_documents {
                                        ui.label("chat.persistentDocument");
                                    } else {
                                        if codex_unavailable {
                                            ui.label("chat.persistentUnavailable");
                                        } else {
                                            if manual_persistent && not_codex {
                                                ui.label("chat.persistentMismatch");
                                            } else {
                                                if !persistent_provider {
                                                    ui.label("chat.persistentModel");
                                                } else {
                                                    if codex {
                                                        ui.label("chat.persistentCodex");
                                                    } else {
                                                        ui.value("persistentUsage");
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if (attached_documents_empty && (persistent || manual_persistent)) && !has_persistent_text {
                                        ui.value("persistentText");
                                    } else { ui.skip(); }
                                });
                            });
                        } else { ui.skip(); }
                    });
                    ui.element("button", "", "cancelSuperMode", |ui| {
                        ui.attr("type", "button");
                        ui.label("chat.superModeCancel");
                    });
                });
            } else { ui.skip(); }
            ui.element("div", "composer-action-bar", "composerActionBar", |ui| {
                ui.element("div", "", "actionGroup", |ui| {
                    if !is_mobile || !is_streaming {
                        ui.value("attachButton");
                    } else { ui.skip(); }
                    ui.widget("companyModeIndicator");
                    if !is_mobile {
                        ui.value("presetControl");
                    } else { ui.skip(); }
                    if (!(is_mobile && is_streaming) && ((model_options || current_name) || model_error)) && on_model_change {
                        ui.widget("modelPicker");
                    } else { ui.skip(); }
                    if is_mobile && is_streaming {
                        ui.element("div", "composer-mobile-actions", "composerMobileActions", |ui| {
                            ui.value("streamActions");
                        });
                    } else { ui.skip(); }
                    if !is_mobile {
                        ui.value("thinkingControl");
                    } else { ui.skip(); }
                    if !is_mobile {
                        ui.value("fastControl");
                    } else { ui.skip(); }
                    if !is_mobile {
                        ui.value("superModeControl");
                    } else { ui.skip(); }
                    if !is_mobile && current_reasoning_text {
                        ui.element("span", "", "reasoning", |ui| {
                            ui.value("currentReasoningText");
                        });
                    } else { ui.skip(); }
                });
                ui.element("div", "", "controlsMenuRef", |ui| {
                    if is_mobile {
                        ui.element("button", "", "chatMoreControls", |ui| {
                            ui.attr("type", "button");
                            ui.value("controlsIcon");
                        });
                    } else {
                        ui.provider("actionButton", |ui| {
                            ui.label("chat.moreControls");
                        });
                    }
                    ui.element("div", "composer-run-options", "composerRunOptions", |ui| {
                        ui.attr("role", "group");
                        if is_mobile {
                            ui.element("fragment", "", "", |ui| {
                                ui.value("presetControl");
                                ui.value("thinkingControl");
                                ui.value("fastControl");
                                ui.value("superModeControl");
                            });
                        } else { ui.skip(); }
                        if !is_streaming && on_tool_preset_change {
                            ui.widget("toolPresetChip");
                        } else { ui.skip(); }
                        if !is_streaming && on_compact {
                            ui.widget("compactChip");
                        } else { ui.skip(); }
                        if is_mobile {
                            ui.value("soundControl");
                        } else { ui.skip(); }
                        if controls_menu_open && !is_mobile {
                            ui.element("button", "composer-icon-button is-active", "composerIconButton", |ui| {
                                ui.attr("type", "button");
                                ui.value("closeIcon");
                            });
                        } else { ui.skip(); }
                    });
                    if is_streaming {
                        ui.widget("stopButton");
                    } else { ui.skip(); }
                    ui.provider("onceVisited", |ui| {
                        ui.widget("liveVoiceButton");
                    });
                    if !is_mobile {
                        ui.value("soundControl");
                    } else { ui.skip(); }
                });
            });
        });
    });
});

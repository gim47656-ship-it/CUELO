// Paired tool results have no separate bubble. Image requests without a
// session never mount an unscoped strip. Text is a React child, not HTML.
view!(message [user, assistant, custom, compaction, bash] |ui| {
    if user { ui.widget("user"); }
    else if assistant { ui.widget("assistant"); }
    else if custom && compaction { ui.widget("compaction"); }
    else if custom { ui.widget("custom"); }
    else if bash { ui.widget("bash"); }
    else { ui.skip(); }
});

view!(content_block [text, thinking, tool, image, tool_image, session, src] |ui| {
    if text {
        ui.component("markdown");
        ui.value("text");
        ui.end();
    } else if thinking { ui.widget("thinking"); }
    else if tool { ui.widget("tool"); }
    else if image && tool_image && session { ui.widget("toolImage"); }
    else if image && !tool_image && src {
        ui.open("img", "", "image");
        ui.attr("alt", "");
        ui.end();
    } else { ui.skip(); }
});

view!(answer [
    message_provider,
    account,
    native_voice,
    same_provider,
    reply_translation,
    translated_reply,
    provider_error,
    recovered_error,
    truncated,
    has_turn_summary,
    written_files,
    has_files,
    message_usage,
    is_streaming,
    usage_open,
    has_estimate,
    text_content,
    copied,
    time
] |ui| {
    ui.element("div", "", "answer", |ui| {
        ui.element("div", "message-assistant-role", "messageAssistantRole", |ui| {
            if message_provider {
                ui.element("fragment", "", "", |ui| {
                    if account {
                        ui.widget("providerIcon");
                    } else { ui.skip(); }
                    if account {
                        ui.element("span", "", "accountName", |ui| {
                            ui.value("accountAlias");
                        });
                    } else { ui.skip(); }
                    if native_voice {
                        ui.element("span", "", "", |ui| {
                            ui.value("st");
                        });
                    } else { ui.skip(); }
                    ui.element("span", "", "", |ui| {
                        if same_provider {
                            ui.value("modelLabel");
                        } else {
                            ui.value("model");
                        }
                    });
                });
            } else { ui.skip(); }
        });
        ui.element("div", "", "body", |ui| {
            ui.value("blockItemsRows");
            if reply_translation && !translated_reply {
                ui.element("div", "reply-translation-note", "replyTranslationNote", |ui| {
                    ui.value("replyTranslationText");
                });
            } else { ui.skip(); }
        });
        if provider_error && recovered_error {
            ui.element("details", "message-recovered-error", "messageRecoveredError", |ui| {
                ui.element("summary", "", "summary", |ui| {
                    ui.label("chat.recoveredError");
                    ui.element("span", "", "detail", |ui| {
                        ui.label("chat.recoveredErrorDetail");
                    });
                });
                ui.element("div", "", "recovery", |ui| {
                    ui.value("providerError");
                });
            });
        } else {
            if provider_error {
                ui.element("div", "", "error", |ui| {
                    ui.attr("role", "alert");
                    if truncated {
                        ui.value("providerError");
                    } else {
                        ui.value("errorText");
                    }
                });
            } else { ui.skip(); }
        }
        if (!has_turn_summary && written_files) && has_files {
            ui.widget("turnWrittenFiles");
        } else { ui.skip(); }
        ui.element("div", "", "meta", |ui| {
            if message_usage && !is_streaming {
                ui.element("button", "message-meta-action", "usageToggle", |ui| {
                    ui.attr("type", "button");
                    if usage_open {
                        ui.value("formatUsage");
                    } else {
                        ui.label("i18n.messageUsage");
                    }
                });
            } else { ui.skip(); }
            if is_streaming && has_estimate {
                ui.element("button", "message-meta-action", "estimateToggle", |ui| {
                    ui.attr("type", "button");
                    if usage_open {
                        ui.value("estimate");
                    } else {
                        ui.label("i18n.messageUsage");
                    }
                });
            } else { ui.skip(); }
            if text_content && !is_streaming {
                ui.element("button", "message-meta-action", "copy", |ui| {
                    if copied {
                        ui.value("copiedIcon");
                    } else {
                        ui.value("copyIcon");
                    }
                    if copied {
                        ui.label("i18n.copied");
                    } else {
                        ui.label("i18n.copy");
                    }
                });
            } else { ui.skip(); }
            if time && !is_streaming {
                ui.element("span", "", "timestamp", |ui| {
                    ui.value("time");
                });
            } else { ui.skip(); }
        });
    });
});

view!(translated_reply [original_open] |ui| {
    ui.element("div", "reply-translation", "replyTranslation", |ui| {
        ui.provider("safeMarkdownBody", |ui| {
            ui.value("translation");
        });
        ui.element("button", "", "button", |ui| {
            ui.attr("type", "button");
            if original_open {
                ui.label("i18n.hideOriginalReply");
            } else {
                ui.label("i18n.showOriginalReply");
            }
        });
        if original_open {
            ui.element("div", "reply-translation-original", "replyTranslationOriginal", |ui| {
                ui.provider("safeMarkdownBody", |ui| {
                    ui.value("original");
                });
            });
        } else { ui.skip(); }
    });
});

view!(user [
    image_blocks,
    attached_documents,
    content,
    input_translation_defined,
    copied,
    can_fork,
    can_navigate,
    forking,
    time
] |ui| {
    ui.element("div", "message-user", "messageUser", |ui| {
        ui.element("div", "", "bubbleRow", |ui| {
            ui.element("div", "message-user-bubble", "messageUserBubble", |ui| {
                if image_blocks {
                    ui.element("div", "", "images", |ui| {
                        ui.value("imageBlocksRows");
                    });
                } else { ui.skip(); }
                if attached_documents {
                    ui.element("div", "", "chatAttachments", |ui| {
                        ui.attr("role", "list");
                        ui.value("attachedDocumentsRows");
                    });
                } else { ui.skip(); }
                if content {
                    ui.provider("safeMarkdownBody", |ui| {
                        ui.value("content");
                    });
                } else { ui.skip(); }
            });
        });
        if input_translation_defined {
            ui.widget("inputTranslationToggle");
        } else { ui.skip(); }
        ui.element("div", "", "meta", |ui| {
            ui.element("div", "", "copyGroup", |ui| {
                ui.element("button", "message-meta-action", "messageMetaAction", |ui| {
                    if copied {
                        ui.value("copiedIcon");
                    } else {
                        ui.value("copyIcon");
                    }
                    if copied {
                        ui.label("i18n.copied");
                    } else {
                        ui.label("i18n.copy");
                    }
                });
            });
            if can_fork || can_navigate {
                ui.element("div", "", "actions", |ui| {
                    if can_navigate {
                        ui.element("button", "", "edit", |ui| {
                            ui.value("editIcon");
                            ui.label("i18n.editFromHere");
                        });
                    } else { ui.skip(); }
                    if can_fork {
                        ui.element("button", "", "fork", |ui| {
                            ui.value("forkIcon");
                            if forking {
                                ui.label("i18n.creating");
                            } else {
                                ui.label("i18n.newSession");
                            }
                        });
                    } else { ui.skip(); }
                });
            } else { ui.skip(); }
            if time {
                ui.element("span", "", "timestamp", |ui| {
                    ui.value("time");
                });
            } else { ui.skip(); }
        });
    });
});

view!(translation [open] |ui| {
    ui.element("div", "message-user-translation", "messageUserTranslation", |ui| {
        ui.element("button", "message-user-translation-toggle", "messageUserTranslationToggle", |ui| {
            ui.attr("type", "button");
            if open {
                ui.label("i18n.hideInputTranslation");
            } else {
                ui.label("i18n.showInputTranslation");
            }
        });
        if open {
            ui.element("div", "message-user-translation-body", "messageUserTranslationBody", |ui| {
                ui.attr("lang", "en");
                ui.provider("safeMarkdownBody", |ui| {
                    ui.value("text");
                });
            });
        } else { ui.skip(); }
    });
});

view!(thinking [loading, error, has_text, duration_defined] |ui| {
    ui.element("div", "markdown-thinking", "markdownThinking", |ui| {
        ui.element("div", "markdown-thinking-content", "", |ui| {
            if loading {
                ui.element("span", "markdown-thinking-status", "", |ui| {
                    ui.label("i18n.loadingThinking");
                });
            } else {
                if error {
                    ui.element("span", "markdown-thinking-error", "", |ui| {
                        ui.value("error");
                    });
                } else {
                    if has_text {
                        ui.provider("markdownBody", |ui| {
                            ui.value("text");
                        });
                    } else {
                        ui.element("span", "markdown-thinking-status", "", |ui| {
                            ui.label("chat.thinking");
                        });
                    }
                }
            }
        });
        if duration_defined && has_text {
            ui.element("span", "markdown-thinking-duration", "", |ui| {
                ui.value("duration");
                ui.text("s");
            });
        } else { ui.skip(); }
    });
});

view!(compaction [tokens_before_defined, time, parsed_summary_body] |ui| {
    ui.element("div", "", "div", |ui| {
        ui.element("div", "", "div2", |ui| {
            ui.element("div", "", "div3", |ui| {
                ui.element("span", "", "span", |ui| {
                    ui.text("compaction");
                });
                if tokens_before_defined {
                    ui.element("span", "", "span2", |ui| {
                        ui.value("chatCompactedFrom");
                    });
                } else { ui.skip(); }
                if time {
                    ui.element("span", "", "span3", |ui| {
                        ui.value("time");
                    });
                } else { ui.skip(); }
            });
            ui.element("div", "", "div4", |ui| {
                ui.element("div", "", "div5", |ui| {
                    ui.label("i18n.conversationCompacted");
                });
                ui.element("div", "", "div6", |ui| {
                    ui.label("i18n.compactionDescription");
                });
                if parsed_summary_body {
                    ui.provider("markdownBody", |ui| {
                        ui.value("parsedSummaryBody");
                    });
                } else {
                    ui.element("span", "", "span4", |ui| {
                        ui.label("i18n.noSummary");
                    });
                }
                ui.widget("compactionFileMetadata");
            });
        });
    });
});

view!(compaction_files [modified_files, read_files] |ui| {
    ui.element("details", "compaction-file-details", "", |ui| {
        ui.element("summary", "", "", |ui| {
            ui.value("i18nFileContext");
        });
        if modified_files {
            ui.widget("compactionFileList");
        } else { ui.skip(); }
        if read_files {
            ui.widget("compactionFileList2");
        } else { ui.skip(); }
    });
});

view!(file_section [] |ui| {
    ui.element("div", "compaction-file-section", "", |ui| {
        ui.element("div", "compaction-file-title", "", |ui| {
            ui.value("title");
        });
        ui.element("ul", "compaction-file-list", "", |ui| {
            ui.value("filesRows");
        });
    });
});

view!(custom_message [
    is_hidden_display,
    time,
    content_expanded,
    images,
    text,
    details_text,
    copied,
    has_details,
    details_expanded
] |ui| {
    ui.element("div", "", "message", |ui| {
        ui.element("div", "", "card", |ui| {
            ui.element("div", "", "heading", |ui| {
                ui.element("span", "", "span", |ui| {
                    ui.value("title");
                });
                if is_hidden_display {
                    ui.element("span", "", "span2", |ui| {
                        ui.label("i18n.hiddenExtensionMessage");
                    });
                } else { ui.skip(); }
                if time {
                    ui.element("span", "", "span3", |ui| {
                        ui.value("time");
                    });
                } else { ui.skip(); }
            });
            if content_expanded {
                ui.element("div", "", "body", |ui| {
                    if images {
                        ui.element("div", "", "images", |ui| {
                            ui.value("imagesRows");
                        });
                    } else { ui.skip(); }
                    if text {
                        ui.provider("markdownBody", |ui| {
                            ui.value("text");
                        });
                    } else {
                        ui.element("span", "", "span4", |ui| {
                            ui.label("i18n.noMessage");
                        });
                    }
                });
            } else {
                ui.element("button", "", "expand", |ui| {
                    if text {
                        ui.value("previewText");
                    } else {
                        ui.label("i18n.showExtensionMessage");
                    }
                });
            }
            ui.element("div", "", "actions", |ui| {
                if text || details_text {
                    ui.element("button", "message-meta-action", "messageMetaAction", |ui| {
                        if copied {
                            ui.label("i18n.copied");
                        } else {
                            ui.label("i18n.copy");
                        }
                    });
                } else { ui.skip(); }
                if has_details || is_hidden_display {
                    ui.element("button", "", "details", |ui| {
                        if is_hidden_display {
                            if content_expanded {
                                ui.label("i18n.collapse");
                            } else {
                                ui.label("i18n.expand");
                            }
                        } else {
                            if details_expanded {
                                ui.label("i18n.hideDetails");
                            } else {
                                ui.label("i18n.showDetails");
                            }
                        }
                    });
                } else { ui.skip(); }
            });
            if has_details && ((is_hidden_display && content_expanded) || (!is_hidden_display && details_expanded)) {
                ui.element("pre", "", "pre", |ui| {
                    ui.value("detailsText");
                });
            } else { ui.skip(); }
        });
    });
});

view!(bash_execution [message_truncated, full_output_url, show_full_button, loading_full, full_error] |ui| {
    ui.element("div", "", "execution", |ui| {
        ui.widget("toolCallBlock");
        if message_truncated && full_output_url {
            ui.element("div", "", "actions", |ui| {
                if show_full_button {
                    ui.element("button", "", "loadFullOutput", |ui| {
                        if loading_full {
                            ui.text("loading…");
                        } else {
                            ui.text("view full output");
                        }
                    });
                } else { ui.skip(); }
                ui.element("a", "", "download", |ui| {
                    ui.text("download full output");
                });
                if full_error {
                    ui.element("span", "", "failure", |ui| {
                        ui.text("(");
                        ui.value("fullError");
                        ui.text(")");
                    });
                } else { ui.skip(); }
            });
        } else { ui.skip(); }
    });
});

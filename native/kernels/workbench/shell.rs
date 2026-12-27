view!(beside_pane [] |ui| {
    ui.element("div", "chat-pane is-idle", "chatPane", |ui| {
        ui.widget("chatPaneHead");
        ui.widget("chatWindow");
    });
});

view!(shell [
    is_compact_workspace,
    navigator_presentation_laid_out,
    beside_drop_active,
    split_fits,
    show_chat,
    deck_replaces_transcript,
    translator_visited,
    show_dock,
    inspector_pinned,
    inspector_shown,
    side_place_open,
    deck_as_sheet,
    palette_open,
    unanswered_open,
    security_visited,
    upkeep_visited,
    settings_config_open,
    relogin_target_defined,
    split_shown,
    main_first,
    beside_pane
] |ui| {
    ui.provider("composerAttachContextProvider", |ui| {
        ui.widget("serverRestartOverlay");
        ui.element("div", "workspace-shell", "workspaceShell", |ui| {
            if !is_compact_workspace {
                ui.value("railContent");
            } else { ui.skip(); }
            ui.element("div", "", "drawerBackdrop", |ui| {
                ui.attr("aria-hidden", "true");
            });
            ui.element("div", "", "sidebarResizerPanelRef", |ui| {
                ui.attr("id", "session-sidebar");
                if is_compact_workspace {
                    ui.value("railContent");
                } else { ui.skip(); }
                ui.element("div", "sidebar-list", "", |ui| {
                    ui.value("sidebarContent");
                });
            });
            if navigator_presentation_laid_out {
                ui.element("div", "", "sidebarGrip", |ui| {
                    ui.attr("aria-controls", "session-sidebar");
                    ui.attr("data-resize-handle", "sidebar");
                });
            } else { ui.skip(); }
            ui.element("div", "workspace-session-region", "workspaceSessionRegion", |ui| {
                ui.element("div", "workspace-header-stack", "workspaceHeaderStack", |ui| {
                    ui.widget("shellStatusBanners");
                    ui.widget("notificationPermission");
                    ui.widget("workspaceHeader");
                    ui.widget("topPanelLayer");
                });
                ui.element("div", "chat-content-layout", "", |ui| {
                    ui.element("div", "chat-session-column", "chatSessionColumn", |ui| {
                        ui.attr("id", "workspace-transcript");
                        if beside_drop_active {
                            ui.element("div", "chat-beside-drop", "chatBesideDrop", |ui| {
                                ui.attr("aria-hidden", "true");
                                ui.element("span", "", "", |ui| {
                                    if split_fits {
                                        ui.label("workspace.dropBeside");
                                    } else {
                                        ui.value("besideBlockedReason");
                                    }
                                });
                            });
                        } else { ui.skip(); }
                        if show_chat {
                            let class = if split_shown { "chat-split is-split" } else { "chat-split" };
                            ui.element("div", class, "", |ui| {
                                if beside_pane && !main_first { ui.value("besidePane"); }
                                ui.element("div", "chat-pane is-active", "chatPane", |ui| {
                                    if split_shown { ui.widget("chatPaneHead"); } else { ui.skip(); }
                                    ui.widget("chatWindow");
                                });
                                if beside_pane && main_first { ui.value("besidePane"); }
                            });
                        } else {
                            if deck_replaces_transcript {
                                ui.element("aside", "workspace-auxiliary-deck-slot is-replacement", "", |ui| {
                                    ui.attr("id", "workspace-auxiliary-panel");
                                    ui.attr("data-workspace-region", "deck");
                                    ui.value("auxiliaryDeckContent");
                                });
                            } else {
                                ui.widget("transcriptPlaceholder");
                            }
                        }
                        if translator_visited {
                            ui.widget("translatorView");
                        } else { ui.skip(); }
                    });
                });
                if show_dock {
                    ui.widget("workspaceDock");
                } else { ui.skip(); }
            });
            if (inspector_pinned && inspector_shown) && !side_place_open {
                ui.element("fragment", "", "", |ui| {
                    ui.widget("inspectorResizeHandle");
                    ui.element("aside", "workspace-auxiliary-deck-slot is-pinned", "", |ui| {
                        ui.attr("id", "workspace-auxiliary-panel");
                        ui.attr("data-workspace-region", "deck");
                        ui.value("auxiliaryDeckContent");
                    });
                });
            } else { ui.skip(); }
            if deck_as_sheet {
                ui.element("div", "inspector-sheet-layer", "", |ui| {
                    ui.element("div", "inspector-sheet-scrim", "inspectorSheetScrim", |ui| {
                        ui.attr("aria-hidden", "true");
                    });
                    ui.element("aside", "workspace-auxiliary-deck-slot is-sheet", "workspaceAuxiliaryDeckSlot", |ui| {
                        ui.attr("id", "workspace-auxiliary-panel");
                        ui.attr("data-workspace-region", "deck");
                        ui.attr("role", "dialog");
                        ui.attr("aria-modal", "true");
                        ui.value("auxiliaryDeckContent");
                    });
                });
            } else { ui.skip(); }
            if palette_open {
                ui.widget("commandPalette");
            } else { ui.skip(); }
        });
        if unanswered_open {
            ui.widget("unansweredQuestionsDialog");
        } else { ui.skip(); }
        if security_visited {
            ui.widget("securityAuditView");
        } else { ui.skip(); }
        if upkeep_visited {
            ui.widget("upkeepView");
        } else { ui.skip(); }
        ui.widget("upkeepNotice");
        if settings_config_open {
            ui.widget("settingsConfig");
        } else { ui.skip(); }
        if relogin_target_defined {
            ui.widget("modelsConfig");
        } else { ui.skip(); }
    });
});

view!(resource_panel [] |ui| {
    ui.provider("onceVisited", |ui| {
        ui.widget("resourcePanel");
    });
});

view!(efficiency_panel [] |ui| {
    ui.provider("onceVisited", |ui| {
        ui.widget("efficiencyPanel");
    });
});

view!(plugin_panel [] |ui| {
    ui.provider("onceVisited", |ui| {
        ui.widget("pluginLabPanel");
    });
});

view!(memory_panel [] |ui| {
    ui.provider("onceVisited", |ui| {
        ui.widget("memoryTraceView");
    });
});

view!(side_chat_panel [] |ui| {
    ui.provider("onceVisited", |ui| {
        ui.widget("sideChatPanel");
    });
});

view!(dock [log_open] |ui| {
    ui.element("div", "workspace-dock", "", |ui| {
        ui.element("div", "workspace-dock-actions", "", |ui| {
            ui.value("shortcuts");
        });
        if log_open {
            ui.element("div", "workspace-dock-output", "workspaceDockOutput", |ui| {
                ui.attr("id", "workspace-output");
                ui.widget("processLogPanel");
            });
        } else { ui.skip(); }
    });
});

view!(header [
    conversation_project_name,
    active_sessions,
    name_error,
    show_chat,
    selected_session_id,
    wide_shell,
    inspector_pinned,
    header_narrow,
    korean,
    show_auxiliary_deck,
    selected_session,
    auto_name_hint
] |ui| {
    ui.element("header", "workspace-header-seam", "workspaceHeaderSeam", |ui| {
        ui.provider("navigationToggle", |ui| {
            ui.widget("navigationIcon");
        });
        ui.element("div", "workspace-session-identity", "workspaceSessionIdentity", |ui| {
            ui.element("div", "workspace-session-where", "", |ui| {
                if conversation_project_name {
                    ui.element("span", "workspace-session-project", "", |ui| {
                        ui.value("conversationProjectName");
                    });
                } else { ui.skip(); }
                if active_sessions {
                    ui.element("span", "workspace-session-running", "", |ui| {
                        ui.element("span", "workbench-lamp", "", |ui| {
                            ui.attr("aria-hidden", "true");
                        });
                        ui.value("workbenchRunningCount");
                    });
                } else { ui.skip(); }
            });
            ui.element("strong", "workspace-session-title", "", |ui| {
                ui.value("boundedSessionTitle");
            });
        });
        ui.element("span", "workspace-session-status", "", |ui| {
            ui.attr("aria-live", "polite");
            ui.value("mainStatusSummary");
        });
        ui.element("span", "sr-only", "", |ui| {
            ui.attr("role", "status");
            if name_error {
                ui.value("autoNameStatusMessage");
            } else {
                ui.text("");
            }
        });
        if show_chat && selected_session_id {
            ui.widget("computerTakeoverControl");
        } else { ui.skip(); }
        if (show_chat && wide_shell) && inspector_pinned {
            ui.element("div", "workspace-layout-presets", "workspaceLayoutPresets", |ui| {
                ui.attr("role", "group");
                ui.value("presets");
            });
        } else { ui.skip(); }
        if show_chat && wide_shell {
            ui.provider("wideToggle", |ui| {
                ui.widget("wideIcon");
                if !header_narrow {
                    ui.element("span", "workspace-wide-toggle-label", "", |ui| {
                        ui.label("layout.wide");
                    });
                } else { ui.skip(); }
            });
        } else { ui.skip(); }
        if show_chat {
            ui.provider("panelToggle", |ui| {
                ui.widget("panelIcon");
            });
        } else { ui.skip(); }
        ui.provider("menuRoot", |ui| {
            ui.provider("menuTrigger", |ui| {
                ui.provider("moreButton", |ui| {
                    ui.widget("moreIcon");
                });
            });
            ui.provider("menuPositioner", |ui| {
                ui.provider("menuContent", |ui| {
                    ui.provider("menuScrollArea", |ui| {
                        ui.provider("menuGroup", |ui| {
                            ui.provider("menuGroupLabel", |ui| {
                                if korean {
                                    ui.text("세션");
                                } else {
                                    ui.text("Session");
                                }
                            });
                            ui.provider("questions", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("unanswered.title");
                                    });
                                });
                            });
                            if show_chat {
                                ui.provider("inspector", |ui| {
                                    ui.provider("menuItemBody", |ui| {
                                        ui.provider("menuItemLabel", |ui| {
                                            if show_auxiliary_deck {
                                                ui.label("inspector.hide");
                                            } else {
                                                ui.label("inspector.show");
                                            }
                                        });
                                    });
                                });
                            } else { ui.skip(); }
                            ui.provider("stats", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("session.title");
                                    });
                                });
                            });
                            ui.provider("history", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("history.label");
                                    });
                                    if !selected_session {
                                        ui.provider("menuItemDescription", |ui| {
                                            ui.label("history.unsaved");
                                        });
                                    } else { ui.skip(); }
                                });
                            });
                            ui.provider("autoNaming", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.value("autoNameLabel");
                                    });
                                    if auto_name_hint {
                                        ui.provider("menuItemDescription", |ui| {
                                            ui.value("autoNameHint");
                                        });
                                    } else { ui.skip(); }
                                });
                            });
                            ui.provider("branches", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("i18n.branches");
                                    });
                                });
                            });
                            ui.provider("system", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("system.label");
                                    });
                                });
                            });
                        });
                        ui.provider("menuGroup", |ui| {
                            ui.provider("menuGroupLabel", |ui| {
                                if korean {
                                    ui.text("환경");
                                } else {
                                    ui.text("Environment");
                                }
                            });
                            ui.widget("notificationPermission");
                            ui.provider("theme", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.value("translate");
                                    });
                                });
                            });
                            ui.value("supportedLocalesRows");
                            ui.provider("settings", |ui| {
                                ui.provider("menuItemBody", |ui| {
                                    ui.provider("menuItemLabel", |ui| {
                                        ui.label("common.settings");
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

view!(rail_button [] |ui| {
    ui.element("button", "workspace-rail-item", "workspaceRailItem", |ui| {
        ui.attr("type", "button");
        ui.widget("workbenchIcon");
        ui.element("span", "workspace-rail-label", "", |ui| {
            ui.value("label");
        });
        ui.value("extra");
    });
});

view!(rail [] |ui| {
    ui.element("nav", "workspace-rail", "workspaceRail", |ui| {
        ui.element("span", "workspace-rail-logo", "", |ui| {
            ui.attr("title", "CUELO");
            ui.widget("cueloMark");
        });
        ui.value("projects");
        ui.value("priority");
        ui.empty("span", "workspace-rail-spacer", "");
        ui.value("translator");
        ui.value("security");
        ui.value("upkeep");
        ui.value("settings");
    });
});

view!(palette [waiting, navigator_presentation_presented, wide_shell, inspector_pinned] |ui| {
    ui.element("div", "workspace-command-layer", "workspaceCommandLayer", |ui| {
        ui.element("div", "workspace-command-palette", "workspaceCommandPalette", |ui| {
            ui.attr("role", "dialog");
            ui.attr("aria-modal", "true");
            ui.widget("paletteTranscriptSearch");
            ui.element("div", "workspace-command-list", "", |ui| {
                if waiting {
                    ui.element("div", "workspace-command-group", "workspaceCommandGroup", |ui| {
                        ui.attr("role", "group");
                        ui.element("h3", "", "", |ui| {
                            ui.attr("aria-hidden", "true");
                            ui.label("workbench.needsInput");
                        });
                        ui.value("sessionActivityRows");
                    });
                } else { ui.skip(); }
                ui.element("div", "workspace-command-group", "workspaceCommandGroup2", |ui| {
                    ui.attr("role", "group");
                    ui.element("h3", "", "", |ui| {
                        ui.attr("aria-hidden", "true");
                        ui.label("palette.groupViews");
                        ui.element("small", "", "", |ui| {
                            ui.label("palette.groupViewsHint");
                        });
                    });
                    ui.value("viewRows");
                });
                ui.element("div", "workspace-command-group", "workspaceCommandGroup3", |ui| {
                    ui.attr("role", "group");
                    ui.element("h3", "", "", |ui| {
                        ui.attr("aria-hidden", "true");
                        ui.label("palette.groupShortcuts");
                    });
                    ui.value("resourceRows");
                });
                ui.element("div", "workspace-command-group", "workspaceCommandGroup4", |ui| {
                    ui.attr("role", "group");
                    ui.element("h3", "", "", |ui| {
                        ui.attr("aria-hidden", "true");
                        ui.label("palette.groupScreen");
                    });
                    ui.element("button", "", "handleSidebarToggle", |ui| {
                        ui.attr("type", "button");
                        ui.element("span", "", "", |ui| {
                            ui.widget("workbenchIcon");
                            if navigator_presentation_presented {
                                ui.label("sidebar.hide");
                            } else {
                                ui.label("sidebar.show");
                            }
                        });
                        ui.element("kbd", "", "", |ui| {
                            ui.text("Ctrl B");
                        });
                    });
                    ui.element("button", "", "toggleWideChat", |ui| {
                        ui.attr("type", "button");
                        ui.element("span", "", "", |ui| {
                            ui.widget("workbenchIcon2");
                            ui.value("translate");
                        });
                    });
                    if wide_shell && inspector_pinned {
                        ui.value("presets");
                    } else { ui.skip(); }
                    ui.element("button", "", "settings", |ui| {
                        ui.attr("type", "button");
                        ui.element("span", "", "", |ui| {
                            ui.widget("workbenchIcon3");
                            ui.label("common.settings");
                        });
                    });
                });
            });
            ui.element("footer", "workspace-command-footer", "", |ui| {
                ui.attr("aria-hidden", "true");
                ui.element("span", "", "", |ui| {
                    ui.element("kbd", "", "", |ui| {
                        ui.text("↑↓");
                    });
                    ui.label("palette.hintMove");
                });
                ui.element("span", "", "", |ui| {
                    ui.element("kbd", "", "", |ui| {
                        ui.text("Enter");
                    });
                    ui.label("palette.hintOpen");
                });
                ui.element("span", "", "", |ui| {
                    ui.element("kbd", "", "", |ui| {
                        ui.text("Esc");
                    });
                    ui.label("palette.hintClose");
                });
            });
        });
    });
});

view!(sidebar [] |ui| {
    ui.element("fragment", "", "", |ui| {
        ui.provider("sessionBesideContextProvider", |ui| {
            ui.widget("sessionSidebar");
        });
        ui.element("div", "navigator-footer", "", |ui| {
            ui.widget("sidebarUsage");
            ui.widget("ompUpdateIndicator");
            ui.widget("repoSyncIndicator");
        });
    });
});

view!(auxiliary [headerless_views_has_active_view, active_view_files, file_open, on_close] |ui| {
    ui.provider("panelExpandContextProvider", |ui| {
        ui.element("aside", "auxiliary-deck", "auxiliaryDeck", |ui| {
            ui.provider("tabsRoot", |ui| {
                ui.element("div", "auxiliary-deck-tabbar", "", |ui| {
                    ui.provider("tabsList", |ui| {
                        ui.value("listedViewsRows");
                    });
                    ui.provider("menuRoot", |ui| {
                        ui.provider("menuTrigger", |ui| {
                            ui.provider("more", |ui| {
                                ui.widget("icon");
                            });
                        });
                        ui.provider("menuPositioner", |ui| {
                            ui.provider("menuContent", |ui| {
                                ui.provider("menuGroup", |ui| {
                                    ui.value("oVERFLOWVIEWSRows");
                                });
                            });
                        });
                    });
                    if headerless_views_has_active_view || (active_view_files && !file_open) {
                        ui.widget("panelExpandToggle");
                    } else { ui.skip(); }
                    if on_close {
                        ui.provider("close", |ui| {
                            ui.widget("icon2");
                        });
                    } else { ui.skip(); }
                    ui.value("widthReadout");
                });
                ui.provider("turn", |ui| {
                    ui.value("turnSlot");
                });
                ui.provider("process", |ui| {
                    ui.value("processSlot");
                });
                ui.provider("efficiency", |ui| {
                    ui.value("efficiencySlot");
                });
                ui.provider("subagents", |ui| {
                    ui.widget("subagentArchivePanel");
                });
                ui.provider("files", |ui| {
                    ui.value("fileSlot");
                });
                ui.provider("sideChat", |ui| {
                    ui.value("sideChatSlot");
                });
                ui.provider("resource", |ui| {
                    ui.value("resourceSlot");
                });
                ui.provider("plugins", |ui| {
                    ui.value("pluginsSlot");
                });
                ui.provider("memory", |ui| {
                    ui.value("memorySlot");
                });
            });
        });
    });
});

view!(pane_head [] |ui| {
    ui.element("div", "chat-pane-head", "", |ui| {
        ui.element("span", "chat-pane-title", "chatPaneTitle", |ui| {
            ui.value("title");
        });
        ui.element("button", "chat-pane-close", "chatPaneClose", |ui| {
            ui.attr("type", "button");
            ui.widget("workbenchIcon");
        });
    });
});

view!(replacement [visible] |ui| {
    if visible {
        ui.open("aside", "workspace-auxiliary-deck-slot is-replacement", "");
        ui.attr("id", "workspace-auxiliary-panel");
        ui.attr("data-workspace-region", "deck");
        ui.value("content");
        ui.end();
    } else { ui.skip(); }
});

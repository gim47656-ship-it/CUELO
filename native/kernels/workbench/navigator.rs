view!(navigator [
    custom_path_open,
    bulk_clear_scope,
    cloud_projects,
    translator_on,
    projects,
    loading,
    project_registry_loaded,
    error,
    project_mutation_error,
    project_groups_empty,
    normalized_project_filter,
    priority
] |ui| {
    ui.element("div", "session-navigator", "sessionNavigator", |ui| {
        if custom_path_open {
            ui.widget("projectPicker");
        } else { ui.skip(); }
        if bulk_clear_scope {
            ui.widget("bulkClearDialog");
        } else { ui.skip(); }
        ui.widget("sidebarHeader");
        ui.widget("yearRecap");
        if cloud_projects && !translator_on {
            ui.element("button", "navigator-cloud-project", "navigatorCloudProject", |ui| {
                ui.attr("type", "button");
                ui.label("cloudProjects.launch");
            });
        } else { ui.skip(); }
        ui.widget("navigatorModeBar");
        if translator_on {
            ui.value("translatorPanel");
        } else { ui.skip(); }
        if !translator_on && projects {
            ui.widget("projectSearch");
        } else { ui.skip(); }
        if !translator_on && projects {
            ui.element("div", "navigator-session-list", "navigatorSessionList", |ui| {
                ui.attr("id", "navigator-projects-panel");
                if loading || !project_registry_loaded {
                    ui.element("div", "", "loadingText", |ui| {
                        ui.label("sidebar.loading");
                    });
                } else { ui.skip(); }
                if error {
                    ui.element("div", "", "errorText", |ui| {
                        ui.value("error");
                    });
                } else { ui.skip(); }
                if project_mutation_error {
                    ui.element("div", "", "errorText", |ui| {
                        ui.value("projectMutationError");
                    });
                } else { ui.skip(); }
                if ((!loading && project_registry_loaded) && !error) && project_groups_empty {
                    ui.element("div", "", "loadingText", |ui| {
                        if normalized_project_filter {
                            ui.label("sidebar.noMatchingProjects");
                        } else {
                            ui.label("sidebar.noSessions");
                        }
                    });
                } else { ui.skip(); }
                if !loading && project_registry_loaded {
                    ui.value("projectSectionsRows");
                } else { ui.skip(); }
            });
        } else { ui.skip(); }
        if !translator_on {
            ui.widget("archivedSessionsSection");
        } else { ui.skip(); }
        if !translator_on && priority {
            ui.widget("priorityPanel");
        } else { ui.skip(); }
    });
});

view!(project [
    is_editing_alias,
    parent_path_null,
    is_mobile,
    is_collapsed,
    sessions_empty,
    is_selected_project,
    session_tree,
    show_more,
    is_expanded
] |ui| {
    ui.element("section", "navigator-project-group", "navigatorProjectGroup", |ui| {
        ui.element("div", "", "projectMenuOpen", |ui| {
            ui.element("button", "", "isCollapsed", |ui| {
                ui.attr("type", "button");
                ui.value("expandIcon");
            });
            if is_editing_alias {
                ui.element("div", "", "aliasField", |ui| {
                    ui.value("folderIcon");
                    ui.empty("input", "", "projectAliasInputRef");
                });
            } else {
                ui.element("button", "navigator-project-name", "navigatorProjectName", |ui| {
                    ui.attr("type", "button");
                    ui.value("directoryIcon");
                    ui.element("span", "", "projectName", |ui| {
                        ui.value("name");
                    });
                    if parent_path_null {
                        ui.skip();
                    } else {
                        ui.element("span", "", "parent", |ui| {
                            ui.value("parentPath");
                        });
                    }
                    ui.value("showProjectActivity");
                });
            }
            if !is_mobile {
                ui.element("button", "", "sidebarNewSessionTitle", |ui| {
                    ui.attr("type", "button");
                    ui.value("addIcon");
                });
            } else { ui.skip(); }
            ui.widget("projectActionsMenu");
        });
        if (!is_collapsed && sessions_empty) && is_selected_project {
            ui.element("div", "", "empty", |ui| {
                ui.label("sidebar.noSessions");
            });
        } else { ui.skip(); }
        if !is_collapsed && session_tree {
            ui.element("div", "", "sessions", |ui| {
                ui.value("sessionTreeRows");
            });
        } else { ui.skip(); }
        if !is_collapsed && show_more {
            ui.element("button", "", "showMore", |ui| {
                ui.attr("type", "button");
                if is_expanded {
                    ui.label("sidebar.showLess");
                } else {
                    ui.label("sidebar.showMore");
                }
            });
        } else { ui.skip(); }
    });
});

view!(temporary [] |ui| {
    ui.element("div", "navigator-project-group", "", |ui| {
        ui.element("button", "navigator-project-row", "navigatorProjectRow", |ui| {
            ui.attr("type", "button");
            ui.element("span", "", "span", |ui| {
                ui.value("icon");
            });
            ui.element("span", "", "span2", |ui| {
                ui.label("sidebar.temporaryProjects");
            });
            ui.element("span", "", "span3", |ui| {
                ui.value("temporaryProjectCount");
            });
            ui.value("showProjectActivity");
        });
    });
});

view!(priority [waiting, running, unread] |ui| {
    ui.element("div", "", "row", |ui| {
        ui.element("button", "", "select", |ui| {
            ui.attr("type", "button");
            ui.element("span", "", "nameGroup", |ui| {
                ui.element("span", "", "sessionName", |ui| {
                    ui.value("title");
                });
                if waiting {
                    ui.widget("waitingSessionIndicator");
                } else { ui.skip(); }
                if running && !waiting {
                    ui.widget("runningSessionIndicator");
                } else { ui.skip(); }
                if !running && unread {
                    ui.widget("unreadSessionIndicator");
                } else { ui.skip(); }
            });
            ui.element("span", "", "projectLabel", |ui| {
                ui.value("project");
            });
        });
        ui.element("button", "", "pinned", |ui| {
            ui.attr("type", "button");
            ui.widget("pinIcon");
        });
    });
});

view!(session_tree [depth_0, has_children, collapsed] |ui| {
    ui.element("div", "", "", |ui| {
        ui.element("div", "", "tree", |ui| {
            if depth_0 {
                ui.empty("div", "", "branch");
            } else { ui.skip(); }
            ui.widget("sessionItem");
        });
        if has_children && !collapsed {
            ui.element("div", "", "", |ui| {
                ui.value("nodeRows");
            });
        } else { ui.skip(); }
    });
});

view!(activity [activity_running_0, activity_unread_0] |ui| {
    ui.element("span", "", "span", |ui| {
        if activity_running_0 {
            ui.element("span", "", "span2", |ui| {
                ui.element("span", "workbench-lamp", "", |ui| {
                    ui.attr("aria-hidden", "true");
                });
                ui.value("activityRunning");
            });
        } else { ui.skip(); }
        if activity_unread_0 {
            ui.element("span", "", "span3", |ui| {
                ui.empty("span", "", "span4");
                ui.value("activityUnread");
            });
        } else { ui.skip(); }
    });
});

view!(session [
    confirm_delete,
    action_error_defined,
    renaming,
    depth_0,
    is_running,
    is_unread,
    session_worktree_branch,
    has_children,
    is_beside,
    session_transient,
    can_offer_beside,
    beside,
    row_menu
] |ui| {
    ui.element("div", "", "row", |ui| {
        if confirm_delete {
            ui.element("fragment", "", "", |ui| {
                ui.element("div", "", "confirmLabel", |ui| {
                    ui.value("sidebarDeleteSession");
                });
                ui.element("div", "", "confirmButtons", |ui| {
                    ui.element("button", "", "handleDeleteConfirm", |ui| {
                        ui.value("icon");
                        ui.label("sidebar.delete");
                    });
                    ui.element("button", "", "handleDeleteCancel", |ui| {
                        ui.label("sidebar.cancel");
                    });
                });
            });
        } else {
            if action_error_defined {
                ui.element("fragment", "", "", |ui| {
                    ui.element("div", "", "error", |ui| {
                        ui.attr("role", "alert");
                        ui.value("sidebarActionFailed");
                    });
                    ui.element("button", "", "dismissError", |ui| {
                        ui.label("sidebar.dismiss");
                    });
                });
            } else {
                if renaming {
                    ui.empty("input", "", "inputRef");
                } else {
                    ui.element("fragment", "", "", |ui| {
                        if depth_0 {
                            ui.value("icon2");
                        } else { ui.skip(); }
                        ui.element("button", "", "selectSession", |ui| {
                            ui.attr("type", "button");
                            ui.element("span", "", "name", |ui| {
                                ui.value("title");
                            });
                            if is_running {
                                ui.widget("runningSessionIndicator");
                            } else { ui.skip(); }
                            if !is_running && is_unread {
                                ui.widget("unreadSessionIndicator");
                            } else { ui.skip(); }
                            if session_worktree_branch {
                                ui.element("span", "", "branch", |ui| {
                                    ui.value("icon3");
                                });
                            } else { ui.skip(); }
                        });
                        if has_children {
                            ui.element("button", "", "toggleChildren", |ui| {
                                ui.value("icon4");
                            });
                        } else { ui.skip(); }
                        if is_beside {
                            ui.element("span", "", "beside", |ui| {
                                ui.label("sidebar.besidePane");
                            });
                        } else { ui.skip(); }
                        if !session_transient {
                            ui.element("div", "", "actions", |ui| {
                                if can_offer_beside && beside {
                                    ui.element("button", "navigator-session-action", "openBeside", |ui| {
                                        ui.attr("type", "button");
                                        ui.widget("workbenchIcon");
                                    });
                                } else { ui.skip(); }
                                ui.element("button", "navigator-session-action", "pin", |ui| {
                                    ui.widget("pinIcon");
                                });
                                ui.element("button", "navigator-session-action", "rename", |ui| {
                                    ui.value("icon5");
                                });
                                ui.element("button", "navigator-session-action", "archive", |ui| {
                                    ui.value("icon6");
                                });
                                ui.element("button", "navigator-session-action", "deleteSession", |ui| {
                                    ui.value("icon");
                                });
                            });
                        } else { ui.skip(); }
                    });
                }
            }
        }
        if row_menu {
            ui.widget("sessionRowMenu");
        } else { ui.skip(); }
    });
});

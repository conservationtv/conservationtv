//! The app's menu, which holds everything the window doesn't:
//!
//! - Agent: open the log folder, open the agent's data folder, and forget the agent;
//! - Environment: the studio to sign in to, prod unless changed, while signed out.

use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Manager as _, Wry};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt as _;

use crate::store::Environment;
use crate::{App, changed};

const LOGS: &str = "logs";
const DATA: &str = "data";
const FORGET: &str = "forget";
const ENVIRONMENT: &str = "environment:";

/// The items whose state follows the app's.
pub struct Items {
    data: MenuItem<Wry>,
    forget: MenuItem<Wry>,
    environments: Vec<(Environment, CheckMenuItem<Wry>)>,
}

pub fn build(app: &AppHandle) -> tauri::Result<(Menu<Wry>, Items)> {
    let data = MenuItemBuilder::with_id(DATA, "Open Data Folder").build(app)?;
    let forget = MenuItemBuilder::with_id(FORGET, "Forget This Connector…").build(app)?;
    let environments = Environment::ALL
        .into_iter()
        .map(|environment| {
            let id = format!("{ENVIRONMENT}{}", environment.label().to_lowercase());
            CheckMenuItem::with_id(app, id, environment.label(), true, false, None::<&str>)
                .map(|item| (environment, item))
        })
        .collect::<tauri::Result<Vec<_>>>()?;

    let application = SubmenuBuilder::new(app, "Conservation.tv Connector")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .copy()
        .select_all()
        .build()?;
    let agent = SubmenuBuilder::new(app, "Connector")
        .text(LOGS, "Open Log Folder")
        .item(&data)
        .separator()
        .item(&forget)
        .build()?;
    let mut environment = SubmenuBuilder::new(app, "Environment");
    for (_, item) in &environments {
        environment = environment.item(item);
    }
    let environment = environment.build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .close_window()
        .build()?;
    let bar = Menu::with_items(app, &[&application, &edit, &agent, &environment, &window])?;
    Ok((
        bar,
        Items {
            data,
            forget,
            environments,
        },
    ))
}

/// Follow the app's state: the agent's items while set up, and the environment only while signed out.
pub fn refresh(app: &AppHandle) {
    let Some(state) = app.try_state::<App>() else {
        return;
    };
    let set_up = state.store().settings().is_some();
    let signed_out = !set_up && state.setup.lock().step.is_none();
    let chosen = state.store().environment();
    let items = &state.menu;
    let _ = items.data.set_enabled(set_up);
    let _ = items.forget.set_enabled(set_up);
    for (environment, item) in &items.environments {
        let _ = item.set_enabled(signed_out);
        let _ = item.set_checked(*environment == chosen);
    }
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    let state = app.state::<App>();
    match id {
        LOGS => {
            if let Err(error) = app.opener().reveal_item_in_dir(&state.log_file) {
                tracing::warn!(%error, "The log folder can't be opened");
            }
        }
        DATA => {
            let Some(settings) = state.store().settings() else {
                return;
            };
            let directory = state.store().agent_directory(&settings.id);
            let opened = std::fs::create_dir_all(&directory)
                .map_err(|error| error.to_string())
                .and_then(|()| {
                    app.opener()
                        .open_path(directory.to_string_lossy(), None::<&str>)
                        .map_err(|error| error.to_string())
                });
            if let Err(error) = opened {
                tracing::warn!(%error, "The data folder can't be opened");
            }
        }
        FORGET => forget(app),
        _ => {
            if let Some(label) = id.strip_prefix(ENVIRONMENT) {
                let signed_out =
                    state.store().settings().is_none() && state.setup.lock().step.is_none();
                let chosen = Environment::ALL
                    .into_iter()
                    .find(|environment| environment.label().to_lowercase() == label);
                if let Some(environment) = chosen
                    && signed_out
                    && let Err(error) = state.store().set_environment(environment)
                {
                    tracing::warn!(error = %format!("{error:#}"), "The environment can't be kept");
                }
                // Clicking a check item toggles it: put each back as the setting says.
                changed(app);
            }
        }
    }
}

/// Stop the agent and forget it, once the person agrees. The studio keeps it.
fn forget(app: &AppHandle) {
    let Some(settings) = app.state::<App>().store().settings() else {
        return;
    };
    let name = settings.name.clone();
    let handle = app.clone();
    app.dialog()
        .message(
            "The connector stops, its service if it runs as one is removed, and this computer forgets its key, its OBS password, its settings and everything it downloaded. The studio keeps the connector: delete it there if it's no longer wanted. Log in again to set this computer up as a new connector.",
        )
        .title(format!("Forget {name}?"))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Forget".to_owned(),
            "Cancel".to_owned(),
        ))
        .show(move |agreed| {
            if !agreed {
                return;
            }
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<App>();
                // The service first, so nothing runs the agent any more.
                if crate::service::installed(&state.data) {
                    if let Err(error) = crate::service::uninstall(&state.data).await {
                        tracing::error!(error = %format!("{error:#}"), "The service can't be uninstalled");
                        crate::alert(&handle, "The connector can't be forgotten", &error);
                        return;
                    }
                    state.service.stop();
                }
                state.runner.stop().await;
                match state.store().forget(&settings.id) {
                    Ok(()) => tracing::info!(name = %settings.name, "Forgot the connector"),
                    Err(error) => {
                        tracing::error!(error = %format!("{error:#}"), "The connector can't be forgotten");
                    }
                }
                changed(&handle);
            });
        });
}

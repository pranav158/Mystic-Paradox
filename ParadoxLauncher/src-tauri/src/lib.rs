mod auth;
mod commands;
mod install;
mod launch;
mod servers;
#[cfg(windows)]
mod single_instance;
// rustfmt resolves `mod` files whatever their cfg, and the public tree has no P2P folder: format it with
// `rustfmt --edition 2021 --check src/p2p/mod.rs` instead.
#[cfg(mystic_p2p)]
#[rustfmt::skip]
mod p2p;
// [2026-10-28] Another optional module (build.rs): present only in builds that carry its folder.
#[cfg(mystic_upscaler)]
#[rustfmt::skip]
mod upscaler;

use tauri::Manager;
#[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
use tauri_plugin_deep_link::DeepLinkExt;

/// Every build's commands, plus any extra paths given (a P2P build adds its own).
macro_rules! launcher_commands {
    ($($extra:path),* $(,)?) => {
        tauri::generate_handler![
            commands::auth::native_restore_session,
            commands::game_files::check_game_files,
            commands::game_files::clean_game_files,
            commands::game_files::check_hosts_file,
            launch::wine_graphics::wine_graphics_status,
            commands::auth::native_get_server_status,
            commands::auth::native_login,
            commands::auth::native_register,
            commands::auth::native_discord_complete,
            commands::auth::native_start_discord_login,
            commands::auth::native_set_username,
            commands::auth::native_logout,
            commands::auth::native_forget_session,
            commands::auth::native_has_saved_session,
            commands::auth::native_get_policy,
            commands::auth::native_refresh_account,
            commands::auth::native_check_username,
            // [2026-10-15] The email code after sign-up or an unverified sign-in, password resets, and the official play switch.
            commands::auth::native_verify_email,
            commands::auth::native_resend_email_code,
            commands::auth::native_forgot_password,
            commands::auth::native_reset_password,
            commands::auth::native_official_play,
            // [2026-10-15] Link and unlink Discord on the Account page (the signed-in official account). Unlinking
            // takes two steps: the emailed code, then the confirmation.
            commands::auth::native_start_discord_link,
            commands::auth::native_start_discord_unlink,
            commands::auth::native_confirm_discord_unlink,
            // [2026-10-15] Launcher notices (banner and tags) from the official backend; anonymous, never an error on a 404.
            commands::notices::native_launcher_notices,
            // [2026-10-14] Terms of Use and Privacy Policy consent, and account deletion (official accounts only).
            commands::account::native_consent_status,
            commands::account::native_accept_consent,
            commands::account::native_deletion_status,
            commands::account::native_request_deletion,
            commands::account::native_cancel_deletion,
            commands::install::get_install_status,
            commands::install::pick_install_path,
            // [2026-10-28] About -> "Check this build": the installed launcher and runtime files against the server's signed release.
            commands::provenance::check_installed_files,
            // [2026-10-16] The UNOFFICIAL BUILD / DEVELOPMENT BUILD badge (a courtesy label; the build profile sets the marker).
            commands::provenance::launcher_build_kind,
            // [2026-10-15] The launcher's own update waits while a game runs or this PC hosts.
            commands::updates::launcher_update_hold_reason,
            commands::launch::is_game_running,
            commands::launch::secure_launch,
            commands::updates::check_runtime_update,
            // [2026-10-15] About -> Runtime: the installed DLL against the signed manifest (read-only).
            commands::updates::verify_installed_runtime,
            commands::updates::install_runtime_update,
            commands::logs::native_get_log_paths,
            commands::logs::native_open_log_folder,
            // [2026-10-17] Upload logs: the newest session and host logs, with per-file results.
            commands::logs::native_upload_logs,
            commands::logs::native_plan_session_upload,
            commands::logs::native_clean_old_sessions,
            commands::logs::native_connection_check,
            commands::logs::native_recent_sessions,
            // [2026-10-13 realms S1] Multi-server list.
            commands::servers::list_servers,
            commands::servers::add_server,
            commands::servers::remove_server,
            commands::servers::select_server,
            commands::servers::acknowledge_local_server,
            commands::servers::set_server_game_exe,
            commands::servers::use_official_install,
            // [2026-10-14 realms] The host key of a Paradox realm: the directory lookup and the stored key.
            commands::servers::realm_lookup,
            commands::servers::set_realm_host_key,
            commands::servers::realm_invites,
            commands::servers::realm_answer_invite,
            commands::servers::realm_request_join,
            commands::servers::realm_listed,
            auth::test_server::native_test_server_status,
            auth::test_server::native_set_test_server,
            $($extra),*
        ]
    };
}

/// The P2P build's commands on top of every build's, plus any extra paths given.
#[cfg(mystic_p2p)]
macro_rules! p2p_commands {
    ($($extra:path),* $(,)?) => {
        launcher_commands!(
            p2p::native_get_p2p_host_settings,
            p2p::realm_host_status,
            p2p::realm_host_start,
            p2p::realm_host_stop,
            p2p::realm_host_restart,
            p2p::realm_host_kick,
            p2p::realm_host_ban,
            p2p::realm_host_unban,
            p2p::realm_host_set_limits,
            p2p::realm_host_join_requests,
            p2p::realm_host_approve_request,
            p2p::realm_host_deny_request,
            p2p::realm_host_invite_player,
            p2p::realm_host_cancel_invite,
            p2p::realm_host_people,
            p2p::realm_host_set_join_policy,
            p2p::realm_host_set_listed,
            p2p::realm_host_create,
            $($extra),*
        )
    };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // [2026-10-18] A second start never opens a second launcher: it is handed to the running one, or told it already runs.
    #[cfg(windows)]
    let _instance = single_instance::ensure_single_instance();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            match app.get_webview_window(launch::MAIN_WINDOW) {
                Some(window) => {
                    if window.is_minimized().unwrap_or(false) {
                        let _ = window.unminimize();
                    }
                    let _ = window.set_focus();
                }
                // Windowless while a game runs (the window was lost): starting the launcher again brings it back.
                None => launch::restore_main_window(app),
            }

            // Windows/Linux: a second protocol invocation while we're already
            // running spawns a new process whose argv carries the URL instead
            // of firing `on_open_url` again — forward it through by hand.
            for arg in argv.iter().skip(1) {
                if let Ok(url) = url::Url::parse(arg) {
                    auth::deep_link::handle_url(app, &url);
                }
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        // Restore size, position and maximised state, but never decorations: the window is
        // frameless by design, and 0.1.44 and earlier saved `decorated: true`, which would bring the
        // native title bar back on top of the custom one.
        // [2026-10-16] Nor visibility: the window starts hidden and is shown once its page has drawn its first frame
        // (`src/lib/windowReveal.ts`, fallback `launch::reveal_main_window_fallback`). With VISIBLE the plugin would show
        // it at restore time, before the page has painted.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::DECORATIONS
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // [2026-10-19] Main server or test server for this run: read before anything calls a backend.
            auth::test_server::init(app.handle());
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                app.deep_link().register_all()?;
            }

            // [2026-10-16] The main window starts hidden; its page shows it after the first frame, or this does.
            launch::reveal_main_window_fallback(app.handle());
            // [2026-10-22] The launcher was launcher.exe before 0.1.90: the installer leaves that file beside Paradox.exe.
            std::thread::spawn(launch::remove_old_launcher_exe);
            auth::deep_link::listen(app.handle().clone());
            auth::deep_link::check_startup_url(app.handle());
            // Silent first-pass signed runtime repair. It never blocks launcher startup; Play
            // performs the strict second repair/verification boundary.
            commands::updates::start_runtime_prefetch(app.handle().clone());
            // Guard heartbeats for the processes this launcher protects (observe-only).
            launch::guard_loop::start(app.handle().clone());
            // P2P builds only: host presence, the control channel and host/join sessions.
            #[cfg(mystic_p2p)]
            p2p::start(app.handle().clone());

            Ok(())
        });
    // A P2P build adds its own commands (p2p/mod.rs).
    // [2026-10-14 realms] The realm host's commands join the P2P build's list (p2p/realm.rs).
    // [2026-10-28] Another optional module adds its own on top (its folder's `upscaler_commands!`).
    #[cfg(all(mystic_p2p, not(mystic_upscaler)))]
    let builder = builder.invoke_handler(p2p_commands!());
    #[cfg(all(mystic_p2p, mystic_upscaler))]
    let builder = builder.invoke_handler(upscaler::upscaler_commands!(p2p_commands));
    #[cfg(all(not(mystic_p2p), mystic_upscaler))]
    let builder = builder.invoke_handler(upscaler::upscaler_commands!(launcher_commands));
    #[cfg(all(not(mystic_p2p), not(mystic_upscaler)))]
    let builder = builder.invoke_handler(launcher_commands!());
    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { .. },
            ..
        } if label == launch::MAIN_WINDOW => launch::note_close_requested(),
        // A window that went away by itself (no explicit exit code) must not end a running game: the launcher
        // stays and rebuilds its window. The title-bar close is an explicit exit and still shuts everything down.
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if launch::on_exit_requested(app_handle, code) {
                api.prevent_exit();
            } else {
                launch::shutdown_all();
            }
        }
        tauri::RunEvent::Exit => launch::shutdown_all(),
        _ => {}
    });
}

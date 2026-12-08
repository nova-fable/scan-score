pub mod backup;
pub mod commands;
pub mod db;
pub mod import;
pub mod midi;
pub mod model;
pub mod mxl;
pub mod omr;
pub mod pdf;
pub mod review;
pub mod tabdetect;
pub mod vlm;

use std::sync::Arc;

use omr::{AppState, OmrQueue};
use tauri::Manager;

/// 把随包的 OCR 语言包安装到 Audiveris 期望的用户数据目录（已存在则跳过）。
/// 任何一步失败都只记日志，不影响应用启动。
fn install_tessdata(resource_dir: Option<&std::path::PathBuf>) {
    let Some(res) = resource_dir else {
        return;
    };
    let bundled = [
        res.join("engine/tessdata"),
        res.join("resources/engine/tessdata"),
        res.join("tessdata"),
    ]
    .iter()
    .map(|d| d.join("eng.traineddata"))
    .find(|p| p.exists())
    .map(|p| p.to_path_buf());
    let Some(bundled) = bundled else {
        log::warn!("未找到随包 tessdata，跳过 OCR 语言包安装");
        return;
    };
    // Audiveris 期望的语言包目录：macOS 在 ~/Library/Application Support，
    // Windows 在 %APPDATA%（Roaming）；HOME 在 Windows 通常未设置，不能复用 macOS 路径
    let user_tess = if cfg!(target_os = "macos") {
        std::env::var("HOME").ok().map(|home| {
            std::path::PathBuf::from(home)
                .join("Library/Application Support/AudiverisLtd/audiveris/tessdata")
        })
    } else {
        std::env::var("APPDATA").ok().map(|d| {
            std::path::PathBuf::from(d).join("AudiverisLtd/audiveris/tessdata")
        })
    };
    let Some(user_tess) = user_tess else {
        return;
    };
    let target = user_tess.join("eng.traineddata");
    if target.exists() {
        return;
    }
    std::fs::create_dir_all(&user_tess).ok();
    match std::fs::copy(&bundled, &target) {
        Ok(_) => log::info!("已安装 OCR 语言包到 {}", target.display()),
        Err(e) => log::warn!("OCR 语言包安装失败: {e}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("无法确定应用数据目录");
            std::fs::create_dir_all(data_dir.join("scores")).ok();
            std::fs::create_dir_all(data_dir.join("covers")).ok();

            let db_path = data_dir.join("library.db");
            let db = db::Db::open(&db_path).expect("无法打开曲库数据库");

            let resource_dir = app.path().resource_dir().ok();

            // 引擎 tessdata 首次安装（Audiveris 期望它在用户数据目录）。
            // 注意：这一步失败/缺资源都不得提前 return —— 提前返回会跳过下面的
            // app.manage(state)，导致所有带 state 的命令报 "state not managed"，
            // 整个应用不可用（缺语言包的安装、以及没拷 engine 资源的 dev 构建都会踩到）
            install_tessdata(resource_dir.as_ref());

            let state = Arc::new(AppState {
                db: Arc::new(db),
                data_dir,
                resource_dir,
                app_handle: app.handle().clone(),
                queue: Arc::new(OmrQueue::new()),
                midi: Arc::new(midi::MidiListener::new()),
            });

            // 启动识别任务 worker
            let worker_state = Arc::clone(&state);
            let queue = Arc::clone(&state.queue);
            queue.spawn_worker(worker_state);

            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::pick_import_files,
            commands::pick_import_folder,
            commands::list_midi_inputs,
            commands::start_midi_listener,
            commands::stop_midi_listener,
            commands::list_folder_scores,
            commands::import_files,
            commands::batch_update_scores,
            commands::import_clipboard_image,
            commands::set_score_tags,
            commands::export_print_html,
            commands::save_recording,
            commands::list_recordings,
            commands::delete_recording,
            commands::list_ab_segments,
            commands::save_ab_segment,
            commands::delete_ab_segment,
            commands::list_marks,
            commands::set_mark,
            commands::delete_mark,
            commands::scores_with_marks,
            commands::add_practice_time,
            commands::list_practice_stats,
            commands::practice_daily,
            commands::practice_goals,
            commands::practice_tempo,
            commands::list_tempo_stats,
            commands::set_segment_target,
            commands::create_playlist,
            commands::delete_playlist,
            commands::list_playlists,
            commands::add_to_playlist,
            commands::remove_from_playlist,
            commands::list_playlist_items,
            commands::import_merged,
            commands::list_scores,
            commands::get_score,
            commands::update_score,
            commands::delete_score,
            commands::read_score_asset,
            commands::start_recognition,
            commands::cancel_recognition,
            commands::list_jobs,
            commands::read_job_log,
            commands::save_alpha_tex,
            commands::save_score_xml,
            commands::review_omr,
            commands::score_bar_map,
            commands::pick_backup_target,
            commands::pick_backup_source,
            commands::export_backup,
            commands::import_backup,
            commands::get_settings,
            commands::set_setting,
            commands::test_vlm_connection,
            commands::fetch_vlm_models,
            commands::get_app_info,
            commands::get_practice_state,
            commands::set_practice_state,
            commands::pick_save_path,
            commands::write_export_bytes,
            commands::export_score_source,
            commands::open_score_asset,
            commands::emit_test_progress,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

//! MIDI 输入监听：跟随练习模式的声音源头。
//!
//! 电子琴（蓝牙经系统 CoreMIDI 配对 / USB）在系统里是普通 MIDI 端口，
//! midir 按端口名连接，回调线程里过滤 note-on 并转发前端
//! （事件风格与 omr.rs 一致：AppHandle.emit + `let _ =` 丢弃错误）。

use std::sync::Mutex;
use std::sync::MutexGuard;

use midir::{MidiInput, MidiInputConnection, MidiInputPort};
use tauri::{AppHandle, Emitter};

use crate::model::{MidiNoteEvent, MidiStatusEvent};

/// midir 约定：连接被系统关闭（设备拔出/断电）时回调收到 [0xF0, 0xFF]
const CONNECTION_CLOSED: [u8; 2] = [0xF0, 0xFF];

pub struct MidiListener {
    connection: Mutex<Option<MidiInputConnection<()>>>,
}

impl MidiListener {
    pub fn new() -> Self {
        Self {
            connection: Mutex::new(None),
        }
    }

    /// 枚举系统当前可见的 MIDI 输入端口名（去重；同型号设备可能出现同名端口）
    pub fn list_ports() -> Vec<String> {
        match MidiInput::new("scan-score-enum") {
            Ok(input) => {
                let mut names: Vec<String> = input
                    .ports()
                    .iter()
                    .filter_map(|p| input.port_name(p).ok())
                    .collect();
                names.sort();
                names.dedup();
                names
            }
            Err(e) => {
                log::warn!("枚举 MIDI 输入失败: {e}");
                Vec::new()
            }
        }
    }

    /// 连接指定端口名（取第一个同名端口）；已有连接先断开。
    /// 回调运行在 midir 自己的线程上，note-on 直接转发前端。
    pub fn start(&self, device: &str, app_handle: AppHandle) -> Result<(), String> {
        let mut current = self.lock();
        if let Some(conn) = current.take() {
            let _ = conn.close();
        }

        let input =
            MidiInput::new("scan-score").map_err(|e| format!("初始化 MIDI 输入失败：{e}"))?;
        let ports = input.ports();
        let port: &MidiInputPort = ports
            .iter()
            .find(|p| input.port_name(p).map(|n| n == device).unwrap_or(false))
            .ok_or_else(|| format!("找不到 MIDI 输入设备「{device}」（可能已断开）"))?;

        let handle = app_handle.clone();
        let conn = input
            .connect(
                port,
                "scan-score-follow",
                move |ts_us: u64, bytes: &[u8], _| {
                    if bytes == &CONNECTION_CLOSED {
                        // 设备拔出/断电：告知前端回到等待状态
                        let _ = handle.emit(
                            "midi://status",
                            MidiStatusEvent {
                                connected: false,
                                error: None,
                            },
                        );
                        return;
                    }
                    // note-on（velocity > 0）；velocity 0 的 note-on 是某些设备的 note-off 写法
                    if bytes.len() >= 3
                        && bytes[0] & 0xF0 == 0x90
                        && bytes[2] > 0
                    {
                        let _ = handle.emit(
                            "midi://note",
                            MidiNoteEvent {
                                pitch: bytes[1] as i32,
                                velocity: bytes[2] as i32,
                                ts: ts_us,
                            },
                        );
                    }
                },
                (),
            )
            .map_err(|e| format!("连接 MIDI 设备「{device}」失败：{e}"))?;

        *current = Some(conn);
        Ok(())
    }

    pub fn stop(&self) {
        if let Some(conn) = self.lock().take() {
            let _ = conn.close();
        }
    }

    pub fn is_running(&self) -> bool {
        self.lock().is_some()
    }

    fn lock(&self) -> MutexGuard<'_, Option<MidiInputConnection<()>>> {
        self.connection.lock().unwrap_or_else(|p| p.into_inner())
    }
}

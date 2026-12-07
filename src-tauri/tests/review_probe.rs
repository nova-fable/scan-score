//! AI 复核的真实链路探针（ignored）：用真实用户库（复制副本）+ 真实 OMR 产物
//! + 真实 VLM 端点跑一遍 review_score。
//!
//!   cargo test --test review_probe -- --ignored --nocapture
//!
//! 依赖本机 ~/Library/Application Support/com.dsjerry.scan-score 里存在
//! 已配置 VLM 的 library.db 与至少一首 ready 的 OMR 谱。

use std::path::PathBuf;

use scan_score_lib::db::Db;
use scan_score_lib::model::ScoreQuery;
use scan_score_lib::review;

fn data_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap())
        .join("Library/Application Support/com.dsjerry.scan-score")
}

#[test]
#[ignore]
fn review_real_score() {
    let data_dir = data_dir();
    let tmp_db = std::env::temp_dir().join("scanscore-review-probe.db");
    std::fs::copy(data_dir.join("library.db"), &tmp_db).expect("copy library.db");
    let db = Db::open(&tmp_db).expect("open db copy");

    let scores = db.list_scores(&ScoreQuery::default()).expect("list_scores");
    let score = scores
        .iter()
        .find(|s| {
            s.status == "ready"
                && s.original_path.is_some()
                && s.musicxml_path
                    .as_deref()
                    .map(|p| p.ends_with(".xml"))
                    .unwrap_or(false)
        })
        .expect("需要至少一首 ready 的 OMR 谱（musicxml_path 为 .xml 且有 original）");
    eprintln!("复核目标: {} ({})", score.title, score.id);

    let xml = std::fs::read_to_string(score.musicxml_path.as_ref().unwrap()).expect("read score.xml");

    let outcome = review::review_score(&db, &data_dir, score, &xml, |done, total, msg| {
        eprintln!("[{done}/{total}] {msg}");
    })
    .expect("review_score 失败");

    eprintln!(
        "== 结果: bars={} chunks={} bars_with_diffs={} diffs={}",
        outcome.bars,
        outcome.chunks,
        outcome.bars_with_diffs,
        outcome.diffs.len()
    );
    for d in &outcome.diffs {
        eprintln!(
            "  bar{} s{:?} #{:?} {}: {} (from={:?} expected={:?})",
            d.bar, d.staff, d.beat, d.kind, d.detail, d.from, d.expected
        );
    }
    for w in &outcome.warnings {
        eprintln!("  warn: {w}");
    }
}

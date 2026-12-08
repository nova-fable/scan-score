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

#[test]
#[ignore]
fn bar_map_real_score() {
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
        .expect("需要至少一首 ready 的 OMR 谱");
    eprintln!("对照目标: {} ({})", score.title, score.id);

    // 先看版面分析的原始输出（系统数 / 每组小节线数），确认聚类是否正常
    {
        let orig = PathBuf::from(score.original_path.clone().unwrap());
        let paths: Vec<PathBuf> = if orig.extension().map(|e| e == "pdf").unwrap_or(false) {
            (0..scan_score_lib::pdf::page_count(&orig).unwrap_or(1))
                .map(|i| {
                    let out = std::env::temp_dir().join(format!("bm-probe-{i}.png"));
                    if !out.exists() {
                        scan_score_lib::pdf::render_page(&orig, i as u32, 1600, &out).unwrap();
                    }
                    out
                })
                .collect()
        } else {
            vec![orig]
        };
        for (i, p) in paths.iter().enumerate() {
            let img = image::open(p).unwrap();
            let systems = review::analyze_layout(&img, 2).unwrap_or_default();
            let counts: Vec<usize> = systems.iter().map(|s| s.barlines.len()).collect();
            eprintln!(
                "  page{} {}x{} systems={} barlines={:?}",
                i + 1,
                img.width(),
                img.height(),
                systems.len(),
                counts
            );
            let (bands, s) = review::debug_staff_bands(&img.to_luma8());
            eprintln!("    s={s} staff_bands={:?}", bands);
            if i == 0 && systems.len() >= 2 {
                // 第 2 个系统的谱表带 → 小节线 x
                let rows: Vec<(u32, u32)> = vec![bands[2], bands[3]];
                let gray = img.to_luma8();
                let xs = review::debug_barline_columns(&gray, &rows);
                eprintln!("    system2 rows={rows:?} barline_x={xs:?}");
                for &x in &xs {
                    for &(t, b) in &rows {
                        let span = (b - t + 1) as f64;
                        let mut run = 0u32;
                        let mut longest = 0u32;
                        for y in t..=b {
                            if gray.get_pixel(x, y)[0] < 160 {
                                run += 1;
                                longest = longest.max(run);
                            } else {
                                run = 0;
                            }
                        }
                        eprint!(" x{x}({t}-{b}):{:.0}%", longest as f64 / span * 100.0);
                    }
                    eprintln!();
                }
            }
        }
    }

    let map = review::bar_map(&data_dir, score, 0, 0).expect("bar_map 失败");
    eprintln!("pages={}", map.pages.len());
    for p in &map.pages {
        eprintln!(
            "  {} {}x{} bars: {}-{} ({}条)",
            p.path,
            p.width,
            p.height,
            p.bars.first().map(|b| b.bar).unwrap_or(0),
            p.bars.last().map(|b| b.bar).unwrap_or(0),
            p.bars.len()
        );
    }
    for w in &map.warnings {
        eprintln!("  warn: {w}");
    }
    // 抽查：所有小节矩形必须单调、在页面范围内
    let mut last_bar = 0i64;
    for p in &map.pages {
        for b in &p.bars {
            assert!(b.bar > last_bar || p.path != map.pages[0].path, "小节号应递增");
            last_bar = b.bar;
            assert!(b.x >= 0.0 && b.x + b.w <= p.width as f64 + 1.0, "x 越界: {b:?}");
            assert!(b.h > 0.0);
        }
    }
}

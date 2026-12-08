use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::model::{
    AbSegment, BarMark, DailyPractice, Job, Playlist, PlaylistItem, PracticeGoals, PracticeState,
    PracticeStatRow, PracticeSuggestion, Score, ScoreQuery, TempoRow, TempoStatRow,
};

/// 线程安全的数据库连接包装
pub struct Db(pub Mutex<Connection>);

impl Db {
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Self::migrate(&conn)?;
        Ok(Self(Mutex::new(conn)))
    }

    fn migrate(conn: &Connection) -> Result<(), rusqlite::Error> {
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS scores (
                id            TEXT PRIMARY KEY,
                title         TEXT NOT NULL,
                composer      TEXT,
                instrument    TEXT NOT NULL DEFAULT 'other',
                source_type   TEXT NOT NULL,
                status        TEXT NOT NULL DEFAULT 'imported',
                original_path TEXT,
                musicxml_path TEXT,
                cover_path    TEXT,
                page_count    INTEGER NOT NULL DEFAULT 0,
                error_message TEXT,
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL,
                reference_url TEXT,
                has_edits     INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_scores_status ON scores(status);
            CREATE TABLE IF NOT EXISTS jobs (
                id          TEXT PRIMARY KEY,
                score_id    TEXT NOT NULL REFERENCES scores(id) ON DELETE CASCADE,
                kind        TEXT NOT NULL,
                state       TEXT NOT NULL DEFAULT 'queued',
                progress    INTEGER NOT NULL DEFAULT 0,
                message     TEXT,
                created_at  TEXT NOT NULL,
                updated_at  TEXT NOT NULL,
                finished_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_jobs_score ON jobs(score_id);
            CREATE TABLE IF NOT EXISTS settings (
                key   TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS practice_state (
                score_id     TEXT PRIMARY KEY REFERENCES scores(id) ON DELETE CASCADE,
                speed        REAL NOT NULL DEFAULT 1.0,
                volume       REAL NOT NULL DEFAULT 1.0,
                loop_enabled INTEGER NOT NULL DEFAULT 0,
                layout       TEXT NOT NULL DEFAULT 'page',
                scale        REAL NOT NULL DEFAULT 1.0,
                ab_start     INTEGER,
                ab_end       INTEGER,
                target_bpm   INTEGER,
                updated_at   TEXT NOT NULL
            );
            "#,
        )?;
        // 增量迁移：多页合并曲谱的原图页列表
        let has_pages_json = Self::column_exists(conn, "scores", "pages_json")?;
        if !has_pages_json {
            conn.execute_batch("ALTER TABLE scores ADD COLUMN pages_json TEXT;")?;
        }
        // 增量迁移：练习状态补节拍器/预备拍列（老库无痛加列，新建表已含这些列时跳过）
        if !Self::column_exists(conn, "practice_state", "metronome_enabled")? {
            conn.execute_batch(
                "ALTER TABLE practice_state ADD COLUMN metronome_enabled INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE practice_state ADD COLUMN metronome_volume REAL NOT NULL DEFAULT 1.5;
                 ALTER TABLE practice_state ADD COLUMN count_in_enabled INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        // 增量迁移:曲谱标签列
        if !Self::column_exists(conn, "scores", "tags_json")? {
            conn.execute_batch("ALTER TABLE scores ADD COLUMN tags_json TEXT;")?;
        }
        // 增量迁移:参考链接列 + 音符纠错标记列
        if !Self::column_exists(conn, "scores", "reference_url")? {
            conn.execute_batch("ALTER TABLE scores ADD COLUMN reference_url TEXT;")?;
        }
        if !Self::column_exists(conn, "scores", "has_edits")? {
            conn.execute_batch("ALTER TABLE scores ADD COLUMN has_edits INTEGER NOT NULL DEFAULT 0;")?;
        }
        // 增量迁移：导入源文件内容哈希（去重）
        if !Self::column_exists(conn, "scores", "content_hash")? {
            conn.execute_batch(
                "ALTER TABLE scores ADD COLUMN content_hash TEXT;
                 CREATE INDEX IF NOT EXISTS idx_scores_hash ON scores(content_hash);",
            )?;
        }
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS ab_segments (
                id         TEXT PRIMARY KEY,
                score_id   TEXT NOT NULL REFERENCES scores(id) ON DELETE CASCADE,
                name       TEXT NOT NULL,
                start_tick INTEGER NOT NULL,
                end_tick   INTEGER NOT NULL,
                target_bpm INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_ab_segments_score ON ab_segments(score_id);
            CREATE TABLE IF NOT EXISTS practice_log (
                id         TEXT PRIMARY KEY,
                score_id   TEXT NOT NULL REFERENCES scores(id) ON DELETE CASCADE,
                played_at  TEXT NOT NULL,
                seconds    INTEGER NOT NULL,
                bpm        INTEGER,
                segment_id TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_practice_log_score ON practice_log(score_id);
            CREATE INDEX IF NOT EXISTS idx_practice_log_time ON practice_log(played_at);
            CREATE TABLE IF NOT EXISTS playlists (
                id         TEXT PRIMARY KEY,
                name       TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS playlist_items (
                id          TEXT PRIMARY KEY,
                playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
                score_id    TEXT NOT NULL REFERENCES scores(id) ON DELETE CASCADE,
                position    INTEGER NOT NULL,
                added_at    TEXT NOT NULL,
                UNIQUE(playlist_id, score_id)
            );
            "#,
        )?;
        // 增量迁移：速度练习闭环（老库无痛加列，新建表已含这些列时跳过）
        if !Self::column_exists(conn, "practice_state", "target_bpm")? {
            conn.execute_batch("ALTER TABLE practice_state ADD COLUMN target_bpm INTEGER;")?;
        }
        if !Self::column_exists(conn, "ab_segments", "target_bpm")? {
            conn.execute_batch("ALTER TABLE ab_segments ADD COLUMN target_bpm INTEGER;")?;
        }
        if !Self::column_exists(conn, "practice_log", "bpm")? {
            conn.execute_batch(
                "ALTER TABLE practice_log ADD COLUMN bpm INTEGER;
                 ALTER TABLE practice_log ADD COLUMN segment_id TEXT;",
            )?;
        }
        // 增量迁移：自动速度爬梯开关与步进
        if !Self::column_exists(conn, "practice_state", "ladder_enabled")? {
            conn.execute_batch(
                "ALTER TABLE practice_state ADD COLUMN ladder_enabled INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE practice_state ADD COLUMN ladder_step INTEGER NOT NULL DEFAULT 2;",
            )?;
        }
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS marks (
                id         TEXT PRIMARY KEY,
                score_id   TEXT NOT NULL REFERENCES scores(id) ON DELETE CASCADE,
                bar_index  INTEGER NOT NULL,
                kind       TEXT NOT NULL,
                text       TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE(score_id, bar_index)
            );
            CREATE INDEX IF NOT EXISTS idx_marks_score ON marks(score_id);
            "#,
        )?;
        Ok(())
    }

    fn column_exists(conn: &Connection, table: &str, column: &str) -> Result<bool, rusqlite::Error> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let name: String = row.get(1)?;
            if name == column {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

fn row_to_score(row: &Row) -> rusqlite::Result<Score> {
    let pages_json: Option<String> = row.get("pages_json").unwrap_or(None);
    let pages: Vec<String> = pages_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let tags_json: Option<String> = row.get("tags_json").unwrap_or(None);
    let tags: Vec<String> = tags_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    Ok(Score {
        id: row.get("id")?,
        title: row.get("title")?,
        composer: row.get("composer")?,
        instrument: row.get("instrument")?,
        source_type: row.get("source_type")?,
        status: row.get("status")?,
        original_path: row.get("original_path")?,
        musicxml_path: row.get("musicxml_path")?,
        cover_path: row.get("cover_path")?,
        pages,
        page_count: row.get("page_count")?,
        error_message: row.get("error_message")?,
        tags,
        reference_url: row.get("reference_url")?,
        has_edits: row.get::<_, Option<i64>>("has_edits").ok().flatten().unwrap_or(0) != 0,
        content_hash: row.get("content_hash").ok().flatten(),
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn row_to_job(row: &Row) -> rusqlite::Result<Job> {
    Ok(Job {
        id: row.get("id")?,
        score_id: row.get("score_id")?,
        kind: row.get("kind")?,
        state: row.get("state")?,
        progress: row.get("progress")?,
        message: row.get("message")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        finished_at: row.get("finished_at")?,
    })
}

impl Db {
    pub fn insert_score(&self, score: &Score) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let pages_json = if score.pages.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&score.pages).unwrap_or_default())
        };
        let tags_json = serde_json::to_string(&score.tags).unwrap_or_default();
        conn.execute(
            "INSERT INTO scores (id, title, composer, instrument, source_type, status,
                 original_path, musicxml_path, cover_path, pages_json, tags_json, page_count, error_message,
                 reference_url, has_edits, content_hash, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                score.id,
                score.title,
                score.composer,
                score.instrument,
                score.source_type,
                score.status,
                score.original_path,
                score.musicxml_path,
                score.cover_path,
                pages_json,
                tags_json,
                score.page_count,
                score.error_message,
                score.reference_url,
                score.has_edits as i64,
                score.content_hash,
                score.created_at,
                score.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_scores(&self, query: &ScoreQuery) -> Result<Vec<Score>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut sql = String::from(
            "SELECT id, title, composer, instrument, source_type, status,
                    original_path, musicxml_path, cover_path, pages_json, tags_json, page_count, error_message,
                    reference_url, has_edits, content_hash, created_at, updated_at
             FROM scores WHERE 1=1",
        );
        let mut binds: Vec<String> = Vec::new();
        if let Some(q) = query.query.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(" AND (title LIKE ?1 OR composer LIKE ?1 OR tags_json LIKE ?1)");
            binds.push(format!("%{q}%"));
        }
        if let Some(instrument) = query.instrument.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND instrument = ?{}", binds.len() + 1));
            binds.push(instrument.to_string());
        }
        if let Some(status) = query.status.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND status = ?{}", binds.len() + 1));
            binds.push(status.to_string());
        }
        if let Some(tag) = query.tag.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM json_each(scores.tags_json) WHERE value = ?{})",
                binds.len() + 1
            ));
            binds.push(tag.to_string());
        }
        sql.push_str(" ORDER BY created_at DESC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(binds.iter()), row_to_score)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn get_score(&self, id: &str) -> Result<Option<Score>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT id, title, composer, instrument, source_type, status,
                    original_path, musicxml_path, cover_path, pages_json, tags_json, page_count, error_message,
                    reference_url, has_edits, content_hash, created_at, updated_at
             FROM scores WHERE id = ?1",
            params![id],
            row_to_score,
        )
        .optional()
    }

    /// 按内容哈希查条目（导入去重）
    pub fn find_score_by_hash(&self, hash: &str) -> Result<Option<Score>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT id, title, composer, instrument, source_type, status,
                    original_path, musicxml_path, cover_path, pages_json, tags_json, page_count, error_message,
                    reference_url, has_edits, content_hash, created_at, updated_at
             FROM scores WHERE content_hash = ?1 LIMIT 1",
            params![hash],
            row_to_score,
        )
        .optional()
    }

    /// 老库回填：content_hash 为 NULL 的条目（id + 原图路径）
    pub fn scores_missing_hash(&self) -> Result<Vec<(String, Option<String>)>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, original_path FROM scores WHERE content_hash IS NULL",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn set_content_hash(&self, id: &str, hash: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET content_hash = ?2 WHERE id = ?1",
            params![id, hash],
        )?;
        Ok(())
    }

    /// 覆盖导入：保留条目 id/元数据/练习数据，替换原文件并回到待识别状态
    pub fn replace_score_original(
        &self,
        id: &str,
        original_path: &str,
        source_type: &str,
        status: &str,
        musicxml_path: Option<&str>,
        cover_path: Option<&str>,
        page_count: i64,
        content_hash: &str,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET original_path = ?2, source_type = ?3, status = ?4,
                    musicxml_path = ?5, cover_path = ?6, page_count = ?7,
                    content_hash = ?8, pages_json = NULL, error_message = NULL,
                    has_edits = 0, updated_at = ?9
             WHERE id = ?1",
            params![
                id,
                original_path,
                source_type,
                status,
                musicxml_path,
                cover_path,
                page_count,
                content_hash,
                now()
            ],
        )?;
        Ok(())
    }

    /// 批量整理：标题/乐器/加标签/移除标签，None/空集 = 不动该字段
    pub fn batch_update_scores(
        &self,
        ids: &[String],
        title: Option<&str>,
        instrument: Option<&str>,
        add_tags: &[String],
        remove_tags: &[String],
    ) -> Result<(), rusqlite::Error> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction()?;
        let now = now();
        for id in ids {
            if let Some(t) = title.filter(|t| !t.is_empty()) {
                tx.execute(
                    "UPDATE scores SET title = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, t, now],
                )?;
            }
            if let Some(i) = instrument.filter(|i| !i.is_empty()) {
                tx.execute(
                    "UPDATE scores SET instrument = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, i, now],
                )?;
            }
            if !add_tags.is_empty() || !remove_tags.is_empty() {
                let cur: Option<String> = tx
                    .query_row(
                        "SELECT tags_json FROM scores WHERE id = ?1",
                        params![id],
                        |r| r.get(0),
                    )
                    .optional()?
                    .flatten();
                let mut tags: Vec<String> = cur
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                tags.retain(|tg| !remove_tags.contains(tg));
                for t in add_tags {
                    if !tags.contains(t) {
                        tags.push(t.clone());
                    }
                }
                let json = serde_json::to_string(&tags).unwrap_or_default();
                tx.execute(
                    "UPDATE scores SET tags_json = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, json, now],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn update_score_meta(
        &self,
        id: &str,
        title: &str,
        composer: Option<&str>,
        instrument: &str,
        reference_url: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET title = ?2, composer = ?3, instrument = ?4,
                    reference_url = ?5, updated_at = ?6 WHERE id = ?1",
            params![id, title, composer, instrument, reference_url, now()],
        )?;
        Ok(())
    }

    pub fn update_score_status(
        &self,
        id: &str,
        status: &str,
        error_message: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET status = ?2, error_message = ?3, updated_at = ?4
             WHERE id = ?1",
            params![id, status, error_message, now()],
        )?;
        Ok(())
    }

    /// 音符纠错编辑落盘后置位（重新识别会覆盖手改的 score.xml，弹确认时要提示）
    pub fn set_score_has_edits(&self, id: &str, has_edits: bool) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET has_edits = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, has_edits as i64, now()],
        )?;
        Ok(())
    }

    pub fn update_score_recognition(
        &self,
        id: &str,
        musicxml_path: &str,
        instrument: &str,
        title: Option<&str>,
        composer: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        // 识别成功：更新识别产物路径与解析出的元数据；手改的 score.xml 被覆盖，纠正标记清零
        conn.execute(
            "UPDATE scores SET musicxml_path = ?2, instrument = ?3, status = 'ready',
                    error_message = NULL, has_edits = 0, updated_at = ?4
             WHERE id = ?1",
            params![id, musicxml_path, instrument, now()],
        )?;
        // 仅当标题仍是导入时的源文件名时，才用识别出的标题替换（保留用户编辑）
        if let Some(t) = title.filter(|t| !t.trim().is_empty()) {
            let (current, original_path): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT title, original_path FROM scores WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
                .unwrap_or((None, None));
            let is_placeholder = match (current, original_path) {
                (Some(cur), Some(orig)) => {
                    let stem = Path::new(&orig)
                        .file_stem()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    cur == stem
                }
                _ => false,
            };
            if is_placeholder {
                conn.execute(
                    "UPDATE scores SET title = ?2 WHERE id = ?1",
                    params![id, t],
                )?;
            }
        }
        if let Some(c) = composer.filter(|c| !c.trim().is_empty()) {
            conn.execute(
                "UPDATE scores SET composer = COALESCE(composer, ?2) WHERE id = ?1",
                params![id, c],
            )?;
        }
        Ok(())
    }

    pub fn delete_score(&self, id: &str) -> Result<usize, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM jobs WHERE score_id = ?1", params![id])?;
        conn.execute("DELETE FROM scores WHERE id = ?1", params![id])
    }

    // ---- jobs ----

    pub fn insert_job(&self, job: &Job) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO jobs (id, score_id, kind, state, progress, message,
                 created_at, updated_at, finished_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                job.id,
                job.score_id,
                job.kind,
                job.state,
                job.progress,
                job.message,
                job.created_at,
                job.updated_at,
                job.finished_at,
            ],
        )?;
        Ok(())
    }

    pub fn update_job(&self, id: &str, state: &str, progress: i64, message: Option<&str>) -> Result<(), rusqlite::Error> {
        let finished = if matches!(state, "done" | "failed" | "canceled") {
            Some(now())
        } else {
            None
        };
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE jobs SET state = ?2, progress = ?3, message = ?4, updated_at = ?5,
                    finished_at = COALESCE(?6, finished_at)
             WHERE id = ?1",
            params![id, state, progress, message, now(), finished],
        )?;
        Ok(())
    }

    pub fn get_job(&self, id: &str) -> Result<Option<Job>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT id, score_id, kind, state, progress, message,
                    created_at, updated_at, finished_at
             FROM jobs WHERE id = ?1",
            params![id],
            row_to_job,
        )
        .optional()
    }

    pub fn list_jobs(&self, score_id: Option<&str>) -> Result<Vec<Job>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let sql = "SELECT id, score_id, kind, state, progress, message,
                          created_at, updated_at, finished_at
                   FROM jobs
                   WHERE (?1 IS NULL OR score_id = ?1)
                   ORDER BY created_at DESC LIMIT 200";
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![score_id], row_to_job)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 取队首待处理任务（按创建时间）
    pub fn next_queued_job(&self) -> Result<Option<Job>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT id, score_id, kind, state, progress, message,
                    created_at, updated_at, finished_at
             FROM jobs WHERE state = 'queued'
             ORDER BY created_at ASC LIMIT 1",
            [],
            row_to_job,
        )
        .optional()
    }

    // ---- 标签 ----

    pub fn set_score_tags(&self, id: &str, tags: &[String]) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE scores SET tags_json = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, serde_json::to_string(tags).unwrap_or_default(), now()],
        )?;
        Ok(())
    }

    // ---- A-B 段落 ----

    pub fn list_ab_segments(&self, score_id: &str) -> Result<Vec<AbSegment>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, score_id, name, start_tick, end_tick, target_bpm FROM ab_segments
             WHERE score_id = ?1 ORDER BY start_tick",
        )?;
        let rows = stmt.query_map(params![score_id], |row| {
            Ok(AbSegment {
                id: row.get(0)?,
                score_id: row.get(1)?,
                name: row.get(2)?,
                start_tick: row.get(3)?,
                end_tick: row.get(4)?,
                target_bpm: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn insert_ab_segment(&self, seg: &AbSegment) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO ab_segments (id, score_id, name, start_tick, end_tick, target_bpm, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                seg.id,
                seg.score_id,
                seg.name,
                seg.start_tick,
                seg.end_tick,
                seg.target_bpm,
                now(),
                now()
            ],
        )?;
        Ok(())
    }

    pub fn set_ab_segment_target(&self, id: &str, bpm: Option<i64>) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "UPDATE ab_segments SET target_bpm = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, bpm, now()],
        )?;
        Ok(())
    }

    pub fn delete_ab_segment(&self, id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM ab_segments WHERE id = ?1", params![id])?;
        Ok(())
    }

    // ---- 小节标记 ----

    pub fn list_marks(&self, score_id: &str) -> Result<Vec<BarMark>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, score_id, bar_index, kind, text, created_at FROM marks
             WHERE score_id = ?1 ORDER BY bar_index",
        )?;
        let rows = stmt.query_map(params![score_id], |row| {
            Ok(BarMark {
                id: row.get(0)?,
                score_id: row.get(1)?,
                bar_index: row.get(2)?,
                kind: row.get(3)?,
                text: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// upsert：同小节重复打标改 kind/text
    pub fn upsert_mark(&self, mark: &BarMark) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO marks (id, score_id, bar_index, kind, text, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(score_id, bar_index) DO UPDATE SET kind = excluded.kind, text = excluded.text",
            params![
                mark.id,
                mark.score_id,
                mark.bar_index,
                mark.kind,
                mark.text,
                mark.created_at
            ],
        )?;
        Ok(())
    }

    pub fn delete_mark(&self, id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM marks WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// 有标记的曲目 id（曲库「有标记」筛选用）
    pub fn score_ids_with_marks(&self) -> Result<Vec<String>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT score_id FROM marks")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<Result<Vec<String>, _>>()?)
    }

    // ---- 练习统计 ----

    pub fn add_practice_log(
        &self,
        score_id: &str,
        seconds: i64,
        bpm: Option<i64>,
        segment_id: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO practice_log (id, score_id, played_at, seconds, bpm, segment_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                uuid::Uuid::new_v4().to_string(),
                score_id,
                now(),
                seconds.max(0),
                bpm,
                segment_id
            ],
        )?;
        Ok(())
    }

    /// 带 BPM 的练习记录（速度爬梯数据源；bpm 为空的历史行不返回）
    pub fn practice_tempo(
        &self,
        score_id: &str,
        days: i64,
    ) -> Result<Vec<TempoRow>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT played_at, bpm, seconds, segment_id FROM practice_log
             WHERE score_id = ?1 AND bpm IS NOT NULL AND date(played_at) >= date('now', ?2)
             ORDER BY played_at",
        )?;
        let rows = stmt.query_map(params![score_id, format!("-{days} days")], |row| {
            Ok(TempoRow {
                played_at: row.get(0)?,
                bpm: row.get(1)?,
                seconds: row.get(2)?,
                segment_id: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 速度爬梯汇总：每曲最快 BPM + 目标（目标在 practice_state，没练过目标行的曲子 JOIN 不出来则为空）
    pub fn list_tempo_stats(&self) -> Result<Vec<TempoStatRow>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.score_id, s.title, MAX(p.bpm), ps.target_bpm
             FROM practice_log p
             JOIN scores s ON s.id = p.score_id
             LEFT JOIN practice_state ps ON ps.score_id = p.score_id
             WHERE p.bpm IS NOT NULL
             GROUP BY p.score_id ORDER BY MAX(p.bpm) DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(TempoStatRow {
                score_id: row.get(0)?,
                title: row.get(1)?,
                max_bpm: row.get(2)?,
                target_bpm: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn list_practice_stats(&self) -> Result<Vec<PracticeStatRow>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.score_id, s.title, s.instrument, SUM(p.seconds), COUNT(*), MAX(p.played_at)
             FROM practice_log p JOIN scores s ON s.id = p.score_id
             GROUP BY p.score_id ORDER BY SUM(p.seconds) DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(PracticeStatRow {
                score_id: row.get(0)?,
                title: row.get(1)?,
                instrument: row.get(2)?,
                total_seconds: row.get(3)?,
                sessions: row.get(4)?,
                last_played_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 近 N 天每日练习秒数(date() 把 rfc3339 归一到 YYYY-MM-DD,字符串比较安全)
    pub fn practice_daily(&self, days: i64) -> Result<Vec<DailyPractice>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT date(played_at) AS day, SUM(seconds) FROM practice_log
             WHERE date(played_at) >= date('now', ?1)
             GROUP BY day ORDER BY day",
        )?;
        let rows = stmt.query_map(params![format!("-{days} days")], |row| {
            Ok(DailyPractice {
                day: row.get(0)?,
                seconds: row.get(1)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 练习打卡总览：目标分钟 + 今日秒数 + streak + 推荐
    pub fn practice_goals(&self) -> Result<PracticeGoals, rusqlite::Error> {
        let goal_min: i64 = self
            .get_setting("practice_goal_min")?
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(15)
            .max(0);
        let today_seconds = {
            let conn = self.0.lock().unwrap();
            conn.query_row(
                "SELECT COALESCE(SUM(seconds), 0) FROM practice_log WHERE date(played_at) = date('now')",
                [],
                |r| r.get(0),
            )?
        };
        Ok(PracticeGoals {
            goal_min,
            today_seconds,
            streak: self.practice_streak(goal_min * 60)?,
            suggestions: self.practice_suggestions(3)?,
        })
    }

    /// 连续达标天数：日秒数 >= goal_seconds（0/负 = 练过就算）算达标；
    /// 今天还没练满时从昨天往回数（进行中不算断）。
    pub fn practice_streak(&self, goal_seconds: i64) -> Result<i64, rusqlite::Error> {
        let need = goal_seconds.max(1);
        let by_day: std::collections::HashMap<String, i64> = {
            let conn = self.0.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT date(played_at) AS day, SUM(seconds) FROM practice_log
                 WHERE date(played_at) >= date('now', '-400 days')
                 GROUP BY day",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            rows.collect::<Result<_, _>>()?
        };
        let mut day = chrono::Utc::now().date_naive();
        let mut streak = 0i64;
        let mut first = true;
        loop {
            let secs = *by_day
                .get(&day.format("%Y-%m-%d").to_string())
                .unwrap_or(&0);
            if secs >= need {
                streak += 1;
            } else if first {
                // 今天还没练满：streak 从昨天往回数
                first = false;
                day -= chrono::Duration::days(1);
                continue;
            } else {
                break;
            }
            first = false;
            day -= chrono::Duration::days(1);
        }
        Ok(streak)
    }

    /// 「今天该练哪首」：最久没练优先，同久则距目标 BPM 最近（gap 最小）者优先
    pub fn practice_suggestions(
        &self,
        limit: usize,
    ) -> Result<Vec<PracticeSuggestion>, rusqlite::Error> {
        let rows = {
            let conn = self.0.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT s.id, s.title,
                        MAX(pl.played_at) AS last_played,
                        ps.target_bpm,
                        (SELECT MAX(p2.bpm) FROM practice_log p2 WHERE p2.score_id = s.id) AS max_bpm
                 FROM scores s
                 LEFT JOIN practice_log pl ON pl.score_id = s.id
                 LEFT JOIN practice_state ps ON ps.score_id = s.id
                 WHERE s.status = 'ready'
                 GROUP BY s.id",
            )?;
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                    r.get::<_, Option<i64>>(4)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?
        };
        let today = chrono::Utc::now().date_naive();
        let mut out: Vec<PracticeSuggestion> = rows
            .into_iter()
            .map(|(score_id, title, last, target, max_bpm)| {
                let days_since = last
                    .as_deref()
                    .and_then(|s| chrono::NaiveDate::parse_from_str(&s[..10], "%Y-%m-%d").ok())
                    .map(|d| (today - d).num_days());
                let gap_bpm = match (target, max_bpm) {
                    (Some(t), Some(m)) if m < t => Some(t - m),
                    (Some(t), None) if t > 0 => Some(t), // 从没记过速度，全差值
                    _ => None,
                };
                PracticeSuggestion { score_id, title, days_since, gap_bpm }
            })
            .collect();
        // 排序键：天数降序（从未练过视为最大）→ gap 升序（无 gap 排后）→ 标题
        out.sort_by(|a, b| {
            b.days_since
                .unwrap_or(i64::MAX)
                .cmp(&a.days_since.unwrap_or(i64::MAX))
                .then_with(|| a.gap_bpm.unwrap_or(i64::MAX).cmp(&b.gap_bpm.unwrap_or(i64::MAX)))
                .then_with(|| a.title.cmp(&b.title))
        });
        out.truncate(limit);
        Ok(out)
    }

    // ---- 歌单 ----

    pub fn create_playlist(&self, name: &str) -> Result<Playlist, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO playlists (id, name, created_at) VALUES (?1, ?2, ?3)",
            params![id, name, now()],
        )?;
        Ok(Playlist {
            id,
            name: name.to_string(),
            item_count: 0,
        })
    }

    pub fn delete_playlist(&self, id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM playlists WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn list_playlists(&self) -> Result<Vec<Playlist>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, COUNT(pi.id) FROM playlists p
             LEFT JOIN playlist_items pi ON pi.playlist_id = p.id
             GROUP BY p.id ORDER BY p.created_at",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Playlist {
                id: row.get(0)?,
                name: row.get(1)?,
                item_count: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn add_to_playlist(&self, playlist_id: &str, score_id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO playlist_items (id, playlist_id, score_id, position, added_at)
             VALUES (?1, ?2, ?3,
                     COALESCE((SELECT MAX(position) + 1 FROM playlist_items WHERE playlist_id = ?2), 1),
                     ?4)",
            params![uuid::Uuid::new_v4().to_string(), playlist_id, score_id, now()],
        )?;
        Ok(())
    }

    pub fn remove_from_playlist(&self, item_id: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM playlist_items WHERE id = ?1", params![item_id])?;
        Ok(())
    }

    pub fn list_playlist_items(&self, playlist_id: &str) -> Result<Vec<PlaylistItem>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT pi.id AS item_id, pi.position, s.id, s.title, s.composer, s.instrument,
                    s.source_type, s.status, s.original_path, s.musicxml_path, s.cover_path,
                    s.pages_json, s.tags_json, s.page_count, s.error_message,
                    s.reference_url, s.has_edits, s.created_at, s.updated_at
             FROM playlist_items pi JOIN scores s ON s.id = pi.score_id
             WHERE pi.playlist_id = ?1 ORDER BY pi.position",
        )?;
        let rows = stmt.query_map(params![playlist_id], |row| {
            Ok(PlaylistItem {
                id: row.get("item_id")?,
                position: row.get("position")?,
                score: row_to_score(row)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    // ---- settings ----

    /// 练习状态：跨会话按曲子恢复（速度/音量/循环/布局/缩放/A-B/节拍器/预备拍）
    pub fn get_practice_state(
        &self,
        score_id: &str,
    ) -> Result<Option<PracticeState>, rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT speed, volume, loop_enabled, layout, scale, ab_start, ab_end,
                    metronome_enabled, metronome_volume, count_in_enabled, target_bpm,
                    ladder_enabled, ladder_step
             FROM practice_state WHERE score_id = ?1",
            params![score_id],
            |row| {
                Ok(PracticeState {
                    speed: row.get(0)?,
                    volume: row.get(1)?,
                    loop_enabled: row.get::<_, i64>(2)? != 0,
                    layout: row.get(3)?,
                    scale: row.get(4)?,
                    ab_start: row.get(5)?,
                    ab_end: row.get(6)?,
                    metronome_enabled: row.get::<_, i64>(7)? != 0,
                    metronome_volume: row.get(8)?,
                    count_in_enabled: row.get::<_, i64>(9)? != 0,
                    target_bpm: row.get(10)?,
                    ladder_enabled: row.get::<_, Option<i64>>(11)?.unwrap_or(0) != 0,
                    ladder_step: row.get::<_, Option<i64>>(12)?.unwrap_or(2),
                })
            },
        )
        .optional()
    }

    pub fn set_practice_state(
        &self,
        score_id: &str,
        p: &PracticeState,
    ) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO practice_state
                (score_id, speed, volume, loop_enabled, layout, scale, ab_start, ab_end,
                 metronome_enabled, metronome_volume, count_in_enabled, target_bpm,
                 ladder_enabled, ladder_step, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(score_id) DO UPDATE SET
                speed = ?2, volume = ?3, loop_enabled = ?4, layout = ?5,
                scale = ?6, ab_start = ?7, ab_end = ?8,
                metronome_enabled = ?9, metronome_volume = ?10, count_in_enabled = ?11,
                target_bpm = ?12, ladder_enabled = ?13, ladder_step = ?14, updated_at = ?15",
            params![
                score_id,
                p.speed,
                p.volume,
                p.loop_enabled as i64,
                p.layout,
                p.scale,
                p.ab_start,
                p.ab_end,
                p.metronome_enabled as i64,
                p.metronome_volume,
                p.count_in_enabled as i64,
                p.target_bpm,
                p.ladder_enabled as i64,
                p.ladder_step,
                now()
            ],
        )?;
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, rusqlite::Error> {        let conn = self.0.lock().unwrap();
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), rusqlite::Error> {
        let conn = self.0.lock().unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ScoreQuery;

    fn score(id: &str, title: &str, status: &str) -> Score {
        Score {
            id: id.to_string(),
            title: title.to_string(),
            composer: None,
            instrument: "piano".into(),
            source_type: "pdf".into(),
            status: status.into(),
            tags: Vec::new(),
            reference_url: None,
            has_edits: false,
            content_hash: None,
            original_path: None,
            musicxml_path: None,
            cover_path: None,
            pages: Vec::new(),
            page_count: 0,
            error_message: None,
            created_at: now(),
            updated_at: now(),
        }
    }

    /// 每个测试线程一个独立的命名内存库，避免共享缓存互踩
    fn test_db(tag: &str) -> Db {
        let name = format!(
            "file:memdb_{tag}_{:?}?mode=memory&cache=shared",
            std::thread::current().id()
        );
        Db::open(Path::new(&name)).unwrap()
    }

    #[test]
    fn test_migrate_and_crud() {
        let db = test_db("crud");
        db.insert_score(&score("s1", "Test", "imported")).unwrap();
        let all = db.list_scores(&ScoreQuery::default()).unwrap();
        assert_eq!(all.len(), 1);

        db.update_score_status("s1", "ready", None).unwrap();
        let got = db.get_score("s1").unwrap().unwrap();
        assert_eq!(got.status, "ready");

        let found = db
            .list_scores(&ScoreQuery {
                query: Some("tes".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(found.len(), 1);

        db.delete_score("s1").unwrap();
        assert!(db.get_score("s1").unwrap().is_none());
    }

    #[test]
    fn test_jobs_and_settings() {
        let db = test_db("jobs");
        db.insert_score(&score("s1", "Test", "imported")).unwrap();
        let job = Job {
            id: "j1".into(),
            score_id: "s1".into(),
            kind: "omr".into(),
            state: "queued".into(),
            progress: 0,
            message: None,
            created_at: now(),
            updated_at: now(),
            finished_at: None,
        };
        db.insert_job(&job).unwrap();
        let next = db.next_queued_job().unwrap().unwrap();
        assert_eq!(next.id, "j1");

        db.update_job("j1", "running", 10, Some("开始")).unwrap();
        let j = db.get_job("j1").unwrap().unwrap();
        assert_eq!(j.state, "running");
        assert_eq!(j.progress, 10);
        assert!(j.finished_at.is_none());

        db.update_job("j1", "done", 100, None).unwrap();
        let j = db.get_job("j1").unwrap().unwrap();
        assert!(j.finished_at.is_some());

        db.set_setting("engine_path", "/tmp/x").unwrap();
        assert_eq!(db.get_setting("engine_path").unwrap().unwrap(), "/tmp/x");
    }

    #[test]
    fn test_content_hash_dedup_and_batch_update() {
        let db = test_db("dedup");
        let mut s = score("s1", "A", "ready");
        s.content_hash = Some("h1".into());
        s.tags = vec!["旧".into()];
        db.insert_score(&s).unwrap();
        db.insert_score(&score("s2", "B", "imported")).unwrap();

        // 哈希查找命中 / 未命中
        assert_eq!(
            db.find_score_by_hash("h1").unwrap().unwrap().id,
            "s1"
        );
        assert!(db.find_score_by_hash("nope").unwrap().is_none());

        // 回填：s2 的 hash 为空
        assert_eq!(db.scores_missing_hash().unwrap().len(), 1);
        db.set_content_hash("s2", "h2").unwrap();
        assert!(db.scores_missing_hash().unwrap().is_empty());

        // 覆盖替换：保 id 复位识别状态
        db.replace_score_original("s1", "/tmp/n.pdf", "pdf", "imported", None, None, 3, "h3")
            .unwrap();
        let got = db.get_score("s1").unwrap().unwrap();
        assert_eq!(got.status, "imported");
        assert_eq!(got.content_hash.as_deref(), Some("h3"));
        assert_eq!(got.title, "A"); // 元数据保留

        // 批量更新：乐器 + 加标签 + 移除标签
        db.batch_update_scores(
            &["s1".into(), "s2".into()],
            None,
            Some("guitar"),
            &["练习".into(), "难点".into()],
            &["旧".into()],
        )
        .unwrap();
        let g1 = db.get_score("s1").unwrap().unwrap();
        let g2 = db.get_score("s2").unwrap().unwrap();
        assert_eq!(g1.instrument, "guitar");
        assert!(g1.tags.contains(&"练习".to_string()));
        assert!(!g1.tags.contains(&"旧".to_string()));
        assert_eq!(g2.instrument, "guitar");

        // 统一标题
        db.batch_update_scores(&["s1".into()], Some("合集"), None, &[], &[])
            .unwrap();
        assert_eq!(db.get_score("s1").unwrap().unwrap().title, "合集");
    }

    #[test]
    fn test_reference_url_and_has_edits() {
        let db = test_db("meta");
        db.insert_score(&score("s1", "Test", "ready")).unwrap();
        db.update_score_meta("s1", "Test", None, "piano", Some("https://example.com/v")).unwrap();
        let got = db.get_score("s1").unwrap().unwrap();
        assert_eq!(got.reference_url.as_deref(), Some("https://example.com/v"));
        assert!(!got.has_edits);

        // 保存纠错置位，重新识别清零
        db.set_score_has_edits("s1", true).unwrap();
        let got = db.get_score("s1").unwrap().unwrap();
        assert!(got.has_edits);
        db.update_score_recognition("s1", "/tmp/score.xml", "piano", None, None).unwrap();
        let got = db.get_score("s1").unwrap().unwrap();
        assert!(!got.has_edits);
    }

    #[test]
    fn test_tempo_log_and_targets() {
        let db = test_db("tempo");
        db.insert_score(&score("s1", "Test", "ready")).unwrap();

        // 带 BPM + 分段的日志；不带的老式调用也要能写
        db.add_practice_log("s1", 30, Some(72), None).unwrap();
        db.add_practice_log("s1", 25, Some(84), Some("seg1")).unwrap();
        db.add_practice_log("s1", 10, None, None).unwrap();
        let tempo = db.practice_tempo("s1", 7).unwrap();
        assert_eq!(tempo.len(), 2, "bpm 为空的历史行不返回");
        assert_eq!(tempo[0].bpm, 72);
        assert_eq!(tempo[1].segment_id.as_deref(), Some("seg1"));

        // 汇总：max bpm + practice_state 里的目标
        db.set_practice_state(
            "s1",
            &PracticeState {
                speed: 1.0,
                volume: 1.0,
                loop_enabled: false,
                layout: "page".into(),
                scale: 1.0,
                ab_start: None,
                ab_end: None,
                metronome_enabled: false,
                metronome_volume: 1.5,
                count_in_enabled: false,
                target_bpm: Some(92),
                ladder_enabled: true,
                ladder_step: 4,
            },
        )
        .unwrap();
        let stats = db.list_tempo_stats().unwrap();
        assert_eq!(stats.len(), 1);
        assert_eq!(stats[0].max_bpm, 84);
        assert_eq!(stats[0].target_bpm, Some(92));

        // 目标速度读回（含爬梯字段往返）
        let ps = db.get_practice_state("s1").unwrap().unwrap();
        assert_eq!(ps.target_bpm, Some(92));
        assert!(ps.ladder_enabled);
        assert_eq!(ps.ladder_step, 4);

        // 分段目标
        let seg = AbSegment {
            id: "seg1".into(),
            score_id: "s1".into(),
            name: "副歌".into(),
            start_tick: 0,
            end_tick: 1920,
            target_bpm: None,
        };
        db.insert_ab_segment(&seg).unwrap();
        db.set_ab_segment_target("seg1", Some(88)).unwrap();
        let segs = db.list_ab_segments("s1").unwrap();
        assert_eq!(segs[0].target_bpm, Some(88));
    }

    /// 往 practice_log 里造一条指定日期的记录（add_practice_log 只会写 now()）
    fn log_at(db: &Db, score_id: &str, days_ago: i64, seconds: i64, bpm: Option<i64>) {
        let played = (chrono::Utc::now() - chrono::Duration::days(days_ago)).to_rfc3339();
        db.0
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO practice_log (id, score_id, played_at, seconds, bpm) VALUES (?1,?2,?3,?4,?5)",
                params![uuid::Uuid::new_v4().to_string(), score_id, played, seconds, bpm],
            )
            .unwrap();
    }

    /// streak：连续达标天数；今天没练满不算断（从昨天数），昨天断了就是 0
    #[test]
    fn test_practice_streak() {
        let db = test_db("streak");
        db.insert_score(&score("s1", "A", "ready")).unwrap();
        // 目标 600s/天：昨天+前天达标，今天 0 → streak = 2
        log_at(&db, "s1", 1, 700, None);
        log_at(&db, "s1", 2, 700, None);
        log_at(&db, "s1", 4, 700, None); // 4 天前达标但 3 天前断了
        assert_eq!(db.practice_streak(600).unwrap(), 2);
        // 今天练满 → 3
        log_at(&db, "s1", 0, 700, None);
        assert_eq!(db.practice_streak(600).unwrap(), 3);
        // 提高目标到 2000 → 今天/昨天都不达标 → 0
        assert_eq!(db.practice_streak(2000).unwrap(), 0);
        // 目标 0 → 练过就算达标
        assert_eq!(db.practice_streak(0).unwrap(), 3);
        // 空库 → 0
        let db2 = test_db("streak2");
        assert_eq!(db2.practice_streak(600).unwrap(), 0);
    }

    /// 推荐排序：从未练过 > 最久没练；同天距目标 BPM 最近优先；非 ready 不推荐
    #[test]
    fn test_practice_suggestions() {
        let db = test_db("suggest");
        db.insert_score(&score("s1", "从没练过", "ready")).unwrap();
        db.insert_score(&score("s2", "五天前-差距大", "ready")).unwrap();
        db.insert_score(&score("s3", "五天前-差距小", "ready")).unwrap();
        db.insert_score(&score("s4", "未识别", "imported")).unwrap();
        db.insert_score(&score("s5", "今天练过", "ready")).unwrap();
        log_at(&db, "s2", 5, 60, Some(100));
        log_at(&db, "s3", 5, 60, Some(115));
        log_at(&db, "s5", 0, 60, None);
        for (id, target) in [("s2", 120i64), ("s3", 120)] {
            db.set_practice_state(
                id,
                &PracticeState {
                    speed: 1.0, volume: 1.0, loop_enabled: false, layout: "page".into(),
                    scale: 1.0, ab_start: None, ab_end: None, metronome_enabled: false,
                    metronome_volume: 1.5, count_in_enabled: false, target_bpm: Some(target),
                    ladder_enabled: false, ladder_step: 2,
                },
            )
            .unwrap();
        }

        let sg = db.practice_suggestions(3).unwrap();
        assert_eq!(sg.len(), 3);
        assert_eq!(sg[0].score_id, "s1");          // 从未练过最先
        assert_eq!(sg[0].days_since, None);
        assert_eq!(sg[1].score_id, "s3");          // 同 5 天：gap 5 < 20 在前
        assert_eq!(sg[1].gap_bpm, Some(5));
        assert_eq!(sg[2].score_id, "s2");
        assert_eq!(sg[2].gap_bpm, Some(20));
        assert!(!sg.iter().any(|s| s.score_id == "s4")); // 非 ready 排除

        // goals 总览：默认目标 15min；今日 60s 未达标；streak 0
        let g = db.practice_goals().unwrap();
        assert_eq!(g.goal_min, 15);
        assert_eq!(g.today_seconds, 60);
        assert_eq!(g.streak, 0);
        db.set_setting("practice_goal_min", "0").unwrap();
        assert_eq!(db.practice_goals().unwrap().streak, 1); // s5 今天练过 → 达标
    }
}

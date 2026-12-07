//! PDF 处理 facade：page_count / render_first_page / page_sizes 三个稳定接口。
//!
//! - macOS：系统内置 `sips`（首页转 PNG）+ `mdls`（页数），零外部依赖
//! - Windows（规划）：pdfium-render + 打包 pdfium.dll，见 cfg(not(target_os = "macos")) 存根
//!
//! 新平台支持时只需实现 imp 模块，调用方（import 流程）不改。

use std::path::Path;

/// 统计 PDF 页数（拿不到时返回 None）
pub fn page_count(path: &Path) -> Option<i64> {
    imp::page_count(path)
}

/// 渲染 PDF 首页为 PNG（封面缩略图）
pub fn render_first_page(path: &Path, out_png: &Path) -> Result<(), String> {
    imp::render_first_page(path, out_png)
}

/// 渲染 PDF 任意页为 PNG（复核/对照用，width 为目标宽度像素）
pub fn render_page(path: &Path, page_index: u32, width: u32, out_png: &Path) -> Result<(), String> {
    imp::render_page(path, page_index, width, out_png)
}

/// 逐页页面尺寸（单位 pt，即 MediaBox 宽高）。拿不到时返回空表。
///
/// 优先直接扫文件里的 `/MediaBox [x y w h]`（页面字典通常未压缩，跨平台、零依赖，
/// 且能拿到**每一页**——多页 PDF 只看首页会漏掉后续大页）；扫不到再走平台兜底。
pub fn page_sizes(path: &Path) -> Vec<(f64, f64)> {
    let sizes = scan_media_boxes(path);
    if sizes.is_empty() {
        imp::page_sizes_fallback(path)
    } else {
        sizes
    }
}

/// 扫描 PDF 原始字节中的全部 /MediaBox，返回 (宽, 高) 列表。
fn scan_media_boxes(path: &Path) -> Vec<(f64, f64)> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    scan_media_boxes_bytes(&bytes)
}

fn scan_media_boxes_bytes(bytes: &[u8]) -> Vec<(f64, f64)> {
    let mut sizes = Vec::new();
    let mut rest = bytes;
    while let Some(pos) = find_subslice(rest, b"/MediaBox") {
        rest = &rest[pos + b"/MediaBox".len()..];
        // MediaBox 的值必须是紧跟的字面量数组 `[x y w h]`；
        // 若是非空白字符（如间接引用 `4 0 R`）则跳过本处继续找，
        // 否则会误吞后面别的对象的数组当成本页尺寸。
        let mut probe = rest;
        while let Some((first, tail)) = probe.split_first() {
            if first.is_ascii_whitespace() {
                probe = tail;
            } else {
                if *first != b'[' {
                    break; // 不是字面量数组 → 放弃这一处
                }
                if let Some((x1, y1, x2, y2)) = parse_four_numbers(tail) {
                    let w = (x2 - x1).abs();
                    let h = (y2 - y1).abs();
                    if w > 0.0 && h > 0.0 {
                        sizes.push((w, h));
                    }
                }
                break;
            }
        }
    }
    sizes
}

fn find_subslice<'a>(haystack: &'a [u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// 在字节流里解析出前 4 个十进制数字（允许负号与小数点）
fn parse_four_numbers(bytes: &[u8]) -> Option<(f64, f64, f64, f64)> {
    let mut nums = Vec::with_capacity(4);
    let mut i = 0;
    while i < bytes.len() && nums.len() < 4 {
        let b = bytes[i];
        if b == b'-' || b == b'+' || b == b'.' || b.is_ascii_digit() {
            let start = i;
            if b == b'-' || b == b'+' {
                i += 1;
            }
            let mut seen_digit = false;
            let mut seen_dot = false;
            while i < bytes.len() {
                let c = bytes[i];
                if c.is_ascii_digit() {
                    seen_digit = true;
                    i += 1;
                } else if c == b'.' && !seen_dot {
                    seen_dot = true;
                    i += 1;
                } else {
                    break;
                }
            }
            if seen_digit {
                if let Ok(v) = std::str::from_utf8(&bytes[start..i])
                    .unwrap_or("")
                    .parse::<f64>()
                {
                    nums.push(v);
                }
            }
        } else if b == b']' {
            break; // 数字不足 4 个就撞到闭括号 → 不是 MediaBox
        } else {
            i += 1;
        }
    }
    match nums.len() {
        4 => Some((nums[0], nums[1], nums[2], nums[3])),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::path::Path;
    use std::process::Command;

    pub fn page_count(path: &Path) -> Option<i64> {
        let out = Command::new("mdls")
            .arg("-name")
            .arg("kMDItemNumberOfPages")
            .arg("-raw")
            .arg(path)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        text.parse::<i64>().ok()
    }

    pub fn render_first_page(path: &Path, out_png: &Path) -> Result<(), String> {
        let out = Command::new("sips")
            .arg("-s")
            .arg("format")
            .arg("png")
            .arg(path)
            .arg("--out")
            .arg(out_png)
            .output()
            .map_err(|e| format!("sips 启动失败: {e}"))?;
        if out.status.success() && out_png.exists() {
            Ok(())
        } else {
            Err(format!(
                "PDF 封面渲染失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ))
        }
    }

    /// sips 只能渲染首页；逐页渲染走 PDFKit（osascript JXA 桥，系统内置、零外部依赖）。
    /// 注意 `thumbnailOfSizeForBox` 按请求尺寸栅格化（不是缩略图缓存），width 给 2000 够 VLM 用。
    const RENDER_PAGE_JXA: &str = r#"ObjC.import('Quartz'); ObjC.import('PDFKit'); ObjC.import('AppKit'); ObjC.import('Foundation');
function run(argv) {
  const pdfPath = argv[0], pageIndex = parseInt(argv[1]), outPath = argv[2], width = parseFloat(argv[3]);
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(pdfPath));
  if (doc.isNil()) throw new Error('PDF 打开失败');
  const page = doc.pageAtIndex(pageIndex);
  if (page === undefined || page.isNil()) throw new Error('没有第 ' + (pageIndex+1) + ' 页（共 ' + doc.pageCount + ' 页）');
  const img = page.thumbnailOfSizeForBox($.NSMakeSize(width, width * 20), $.kPDFDisplayBoxMediaBox);
  const rep = $.NSBitmapImageRep.alloc.initWithData(img.TIFFRepresentation);
  const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  if (!png.writeToFileAtomically(outPath, true)) throw new Error('PNG 写入失败');
}
"#;

    pub fn render_page(path: &Path, page_index: u32, width: u32, out_png: &Path) -> Result<(), String> {
        let script = std::env::temp_dir().join("scanscore-render-page.js");
        std::fs::write(&script, RENDER_PAGE_JXA).map_err(|e| format!("写入渲染脚本失败: {e}"))?;
        let out = Command::new("osascript")
            .arg("-l")
            .arg("JavaScript")
            .arg(&script)
            .arg(path)
            .arg(page_index.to_string())
            .arg(out_png)
            .arg(width.to_string())
            .output()
            .map_err(|e| format!("osascript 启动失败: {e}"))?;
        if out.status.success() && out_png.exists() {
            Ok(())
        } else {
            Err(format!(
                "PDF 第 {} 页渲染失败: {}",
                page_index + 1,
                String::from_utf8_lossy(&out.stderr).trim()
            ))
        }
    }

    /// 兜底：mdls 取首页尺寸（Spotlight 索引；拿不到返回空表）
    pub fn page_sizes_fallback(path: &Path) -> Vec<(f64, f64)> {
        let mut sizes = Vec::new();
        for name in ["kMDItemPageWidth", "kMDItemPageHeight"] {
            let out = Command::new("mdls")
                .arg("-name")
                .arg(name)
                .arg("-raw")
                .arg(path)
                .output();
            let v = out
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .and_then(|s| s.parse::<f64>().ok());
            match v {
                Some(v) if v > 0.0 => sizes.push(v),
                _ => return Vec::new(),
            }
        }
        vec![(sizes[0], sizes[1])]
    }
}

#[cfg(windows)]
mod imp {
    // Windows: pdfium-render + 随包 pdfium.dll（Cargo.toml [target.'cfg(windows)'.dependencies]）
    use pdfium_render::prelude::*;
    use std::path::Path;

    fn open(_path: &Path) -> Result<Pdfium, String> {
        // 解析 pdfium.dll: 可执行文件目录 / 资源目录 / PDFIUM_DLL 环境变量
        let mut candidates = Vec::new();
        if let Ok(env_path) = std::env::var("PDFIUM_DLL") {
            candidates.push(PathBuf::from(env_path));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("pdfium.dll"));
            }
        }
        let lib = candidates
            .into_iter()
            .find(|p| p.exists())
            .ok_or("未找到 pdfium.dll（应随应用打包）")?;
        let bindings = Pdfium::bind_to_library(&lib).map_err(|e| e.to_string())?;
        Ok(Pdfium::new(bindings))
    }

    pub fn page_count(path: &Path) -> Option<i64> {
        let pdfium = open(path).ok()?;
        let doc = pdfium.load_pdf_from_file(path, None).ok()?;
        Some(doc.pages().len() as i64)
    }

    pub fn render_first_page(path: &Path, out_png: &Path) -> Result<(), String> {
        render_page(path, 0, 800, out_png)
    }

    pub fn render_page(path: &Path, page_index: u32, width: u32, out_png: &Path) -> Result<(), String> {
        let pdfium = open(path)?;
        let doc = pdfium
            .load_pdf_from_file(path, None)
            .map_err(|e| e.to_string())?;
        let page = doc
            .pages()
            .get(page_index as u16)
            .map_err(|e| e.to_string())?;
        let config = PdfRenderConfig::new().set_target_width(width as i32);
        let bitmap = page
            .render_with_config(&config)
            .map_err(|e| e.to_string())?;
        bitmap
            .as_image()
            .save_with_format(out_png, image::ImageFormat::Png)
            .map_err(|e| e.to_string())
    }

    /// 兜底：pdfium 逐页取尺寸（MediaBox 扫描失败时）
    pub fn page_sizes_fallback(path: &Path) -> Vec<(f64, f64)> {
        let Ok(pdfium) = open(path) else {
            return Vec::new();
        };
        let Ok(doc) = pdfium.load_pdf_from_file(path, None) else {
            return Vec::new();
        };
        doc.pages()
            .iter()
            .map(|p| (p.width().value as f64, p.height().value as f64))
            .collect()
    }
    use std::path::PathBuf;
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use std::path::Path;

    pub fn page_count(_path: &Path) -> Option<i64> {
        None
    }

    pub fn render_first_page(_path: &Path, _out_png: &Path) -> Result<(), String> {
        Err("PDF 封面渲染暂不支持当前平台".into())
    }

    pub fn render_page(
        _path: &Path,
        _page_index: u32,
        _width: u32,
        _out_png: &Path,
    ) -> Result<(), String> {
        Err("PDF 逐页渲染暂不支持当前平台".into())
    }

    pub fn page_sizes_fallback(_path: &Path) -> Vec<(f64, f64)> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_mediabox_reads_all_pages() {
        let bytes =
            b"%PDF-1.4\n1 0 obj\n<< /Type /Page /MediaBox [ 0 0 2279.06 3401.57 ] >>\nendobj\n\
                     2 0 obj\n<< /Type /Page /MediaBox[0 0 595.28 841.89] >>\nendobj\n";
        let sizes = scan_media_boxes_bytes(bytes);
        assert_eq!(sizes.len(), 2, "应扫出两页尺寸: {sizes:?}");
        assert!((sizes[0].0 - 2279.06).abs() < 1e-6);
        assert!((sizes[0].1 - 3401.57).abs() < 1e-6);
        assert!((sizes[1].0 - 595.28).abs() < 1e-6);
    }

    #[test]
    fn scan_mediabox_skips_indirect_reference() {
        // /MediaBox 4 0 R（间接引用）不能误吞后面别的对象的数组
        let bytes = b"/MediaBox 4 0 R >>\n5 0 obj << /Foo [1 2 3 4] >>";
        let sizes = scan_media_boxes_bytes(bytes);
        assert!(sizes.is_empty(), "间接引用应跳过而非误解析: {sizes:?}");
    }

    #[test]
    fn scan_mediabox_skips_zero_size() {
        let bytes = b"/MediaBox [ 0 0 0 0 ] /MediaBox [ 0 0 100 200 ]";
        let sizes = scan_media_boxes_bytes(bytes);
        assert_eq!(sizes.len(), 1, "零尺寸页应被过滤: {sizes:?}");
        assert!((sizes[0].1 - 200.0).abs() < 1e-6);
    }

    #[test]
    fn page_sizes_returns_empty_for_missing_file() {
        assert!(page_sizes(Path::new("/nonexistent/x.pdf")).is_empty());
    }
}

pub mod archive;
pub mod clipboard;
pub mod formatter;
pub mod models;
pub mod ocr;
pub mod parser;
pub mod redactor;
pub mod skill;
pub mod store;
pub mod updater;

pub use models::{
    AppSettings, AttachmentItem, AttachmentKind, BatchSummary, ChatBatch, ChatMessage,
    ImportOutcome, OutputFormat, RedactionEntry,
};
pub use store::RelayStore;
pub use updater::{check_for_updates, UpdateCheckResult};

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use tempfile::TempDir;
    use zip::write::SimpleFileOptions;

    fn make_test_zip(dir: &std::path::Path, entries: &[(&str, &[u8])]) -> std::path::PathBuf {
        let zip_path = dir.join("wechat-export.zip");
        let file = File::create(&zip_path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        for (name, data) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
        zip_path
    }

    #[test]
    fn imports_zip_formats_markdown_redacts_and_restores() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let transcript = "\u{FEFF}张三 10:01\r\n我跟星辰科技有限公司谈好了，报价50000元，联系电话13800138000\r\n\r\n李四 10:02\r\n收到，发我邮箱 lisi@example.com\r\n";
        let zip_path = make_test_zip(
            tmp.path(),
            &[
                ("聊天记录.txt", transcript.as_bytes()),
                ("images/quote.png", b"\x89PNG\r\n\x1a\n"),
                ("../escape.txt", b"zipslip-should-be-blocked"),
            ],
        );

        let outcome = store
            .import_paths(&[zip_path], None, Some(false), false)
            .unwrap();

        assert_eq!(outcome.batch.messages.len(), 2);
        assert_eq!(outcome.batch.attachments.len(), 1);
        assert!(outcome.rendered_output.contains("**张三** `10:01`"));
        assert!(outcome.rendered_output.contains("### 附件（本地路径）"));
        assert!(!tmp.path().join("escape.txt").exists());

        // Turn on redaction
        let redacted = store
            .set_redacted(&outcome.batch.id, true, false)
            .unwrap();
        assert!(redacted.batch.redacted);
        assert!(!redacted.rendered_output.contains("13800138000"));
        assert!(!redacted.rendered_output.contains("50000元"));
        assert!(!redacted.rendered_output.contains("星辰科技有限公司"));
        assert!(!redacted.rendered_output.contains("lisi@example.com"));
        assert!(redacted.rendered_output.contains("[人物A]"));
        assert!(redacted.rendered_output.contains("[金额1]"));
        assert!(redacted.rendered_output.contains("[手机号1]"));

        // Restore AI reply containing placeholders
        let ai_reply = "已整理：请[人物A]向[机构1]确认[金额1]，并抄送[邮箱1]。";
        let restored = store.restore_text(&outcome.batch.id, ai_reply).unwrap();
        assert_eq!(
            restored,
            "已整理：请张三向星辰科技有限公司确认50000元，并抄送lisi@example.com。"
        );
    }

    #[test]
    fn text_only_markdown_omits_attachment_section() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let outcome = store
            .import_plain_text("小明: 明天下午三点开会\n小红: 好的", None, Some(false), false)
            .unwrap();

        assert_eq!(outcome.batch.messages.len(), 2);
        assert!(outcome.rendered_output.contains("**小明**"));
        assert!(!outcome.rendered_output.contains("附件（本地路径）"));
    }

    #[test]
    fn merges_two_batches_cleanly() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let b1 = store
            .import_plain_text("张三 10:01\n第一批消息", None, Some(false), false)
            .unwrap();
        let b2 = store
            .import_plain_text("李四 10:05\n第二批消息", None, Some(false), false)
            .unwrap();

        let merged = store
            .merge_batches(&b1.batch.id, &b2.batch.id, false)
            .unwrap();
        assert_eq!(merged.batch.messages.len(), 2);
        assert!(merged.rendered_output.contains("第一批消息"));
        assert!(merged.rendered_output.contains("第二批消息"));
    }
}

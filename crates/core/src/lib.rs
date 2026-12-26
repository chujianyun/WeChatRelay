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
    ClipboardRestoreResult, ImportOutcome, InboxConsumeReport, InboxImportError, MergeOutcome,
    OutputFormat, RedactionEntry, RelayFeedbackEffect, RestoreResult, ThemeMode,
};
pub use skill::{
    check_cli_status, check_cli_status_with_env, check_skill_status, install_agent_skills,
    install_agent_skills_with_options, install_cli_to_path, install_cli_to_path_with_env,
    uninstall_agent_skills, CliEnvContext, CliInstallState, CliInstallStatus, CliInstallStrategy,
    SkillFileStatus, SkillInstallReport, SkillStatusReport, SkillUninstallReport,
};
pub use store::RelayStore;
pub use updater::{check_for_updates, UpdateCheckResult};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::formatter::{collapse_home_prefix, render_batch_with_redaction};
    use crate::redactor::restore_redacted_text_detailed;
    use crate::skill::{bootstrap_skill_markdown, live_skill_guide, MACOS_BUNDLED_CLI_PATH};
    use std::fs::{self, File};
    use std::io::Write;
    use std::path::PathBuf;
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

    #[test]
    fn single_char_and_stopword_speaker_does_not_corrupt_body_text() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let transcript = "风 10:01\n今天风很大，注意风险控制，@A 帮我看看API文档\n\nA 10:02\n好的 @风 我马上看，我在Apple文档里查一下";
        let outcome = store
            .import_plain_text(transcript, None, Some(true), false)
            .unwrap();

        // Speaker headers MUST be redacted
        assert!(outcome.rendered_output.contains("**[人物A]** `10:01`"));
        assert!(outcome.rendered_output.contains("**[人物B]** `10:02`"));
        // Normal Chinese words containing "风" and English words containing "A" MUST NOT be corrupted
        assert!(outcome.rendered_output.contains("今天风很大，注意风险控制"));
        assert!(outcome.rendered_output.contains("API文档"));
        assert!(outcome.rendered_output.contains("Apple文档"));
        // Explicit @mentions SHOULD be redacted
        assert!(outcome.rendered_output.contains("@[人物B] 帮我看看"));
        assert!(outcome.rendered_output.contains("好的 @[人物A] 我马上看"));
    }

    #[test]
    fn attachment_path_collapses_home_and_redacts_sensitive_filename() {
        assert_eq!(
            collapse_home_prefix("/Users/alice/Documents/secret.pdf"),
            "~/Documents/secret.pdf"
        );
        assert_eq!(
            collapse_home_prefix(r"C:\Users\bob\Downloads\contract.pdf"),
            r"~\Downloads\contract.pdf"
        );

        let batch = ChatBatch {
            id: "test-batch".to_string(),
            title: "合同讨论".to_string(),
            created_at: chrono::Utc::now(),
            source_dir: None,
            raw_text: String::new(),
            messages: vec![ChatMessage {
                id: "m1".to_string(),
                speaker: Some("张三".to_string()),
                timestamp: Some("10:00".to_string()),
                content: "合同见附件".to_string(),
                selected: true,
                is_noise: false,
                depth: 0,
                parent_id: None,
            }],
            attachments: vec![AttachmentItem {
                id: "a1".to_string(),
                file_name: "星辰科技有限公司-张三-报价50000元.png".to_string(),
                path: PathBuf::from(
                    "/Users/alice/Library/Application Support/WeChatRelay/batches/b1/files/星辰科技有限公司-张三-报价50000元.png",
                ),
                kind: AttachmentKind::Image,
                ocr_text: Some("甲方：星辰科技有限公司".to_string()),
                selected: true,
            }],
            missing_attachments: Vec::new(),
            redacted: true,
            redaction_map: vec![
                RedactionEntry {
                    placeholder: "[人物A]".to_string(),
                    original: "张三".to_string(),
                    category: "speaker".to_string(),
                    excluded: false,
                    hit_count: 2,
                },
                RedactionEntry {
                    placeholder: "[机构1]".to_string(),
                    original: "星辰科技有限公司".to_string(),
                    category: "company".to_string(),
                    excluded: false,
                    hit_count: 2,
                },
                RedactionEntry {
                    placeholder: "[金额1]".to_string(),
                    original: "50000元".to_string(),
                    category: "amount".to_string(),
                    excluded: false,
                    hit_count: 1,
                },
            ],
            include_ocr: true,
        };

        let md = render_batch_with_redaction(&batch, OutputFormat::Markdown, true);
        assert!(!md.contains("/Users/alice"));
        assert!(!md.contains("星辰科技有限公司"));
        assert!(!md.contains("50000元"));
        assert!(md.contains("~/Library/Application Support/WeChatRelay/batches/b1/files/[机构1]-[人物A]-报价[金额1].png"));
        assert!(md.contains("[图片 OCR · [机构1]-[人物A]-报价[金额1].png]"));
    }

    #[test]
    fn broken_inbox_archive_is_isolated_to_failed_dir() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let bad_zip = store.inbox_dir().join("corrupted.zip");
        fs::write(&bad_zip, b"not-a-valid-zip-archive").unwrap();

        let first = store.consume_inbox_detailed(false).unwrap();
        assert!(first.imported.is_empty());
        assert_eq!(first.failed.len(), 1);
        assert_eq!(first.failed[0].file_name, "corrupted.zip");
        assert!(!bad_zip.exists());

        let isolated = store.inbox_dir().join("failed").join("corrupted.zip");
        let err_note = PathBuf::from(format!("{}.error.txt", isolated.display()));
        assert!(isolated.exists());
        assert!(err_note.exists());

        // Second consume must NOT retry the isolated broken file
        let second = store.consume_inbox_detailed(false).unwrap();
        assert!(second.imported.is_empty());
        assert!(second.failed.is_empty());
    }

    #[test]
    fn skill_markdown_and_guide_include_bundle_fallback_path() {
        let boot = bootstrap_skill_markdown();
        assert!(boot.contains("command -v wechat-relay"));
        assert!(boot.contains(MACOS_BUNDLED_CLI_PATH));

        let guide = live_skill_guide();
        assert!(guide.contains("command -v wechat-relay"));
        assert!(guide.contains(MACOS_BUNDLED_CLI_PATH));
        assert!(guide.contains("merge <target-batch-id> <source-batch-id>"));
        assert!(guide.contains("ocr <batch-id|latest>"));
        assert!(guide.contains("--to-clipboard"));
    }

    #[test]
    fn restore_supports_fullwidth_brackets_and_reports_remaining_placeholders() {
        let entries = vec![
            RedactionEntry {
                placeholder: "[人物A]".to_string(),
                original: "张三".to_string(),
                category: "speaker".to_string(),
                excluded: false,
                hit_count: 1,
            },
            RedactionEntry {
                placeholder: "[金额1]".to_string(),
                original: "50000元".to_string(),
                category: "amount".to_string(),
                excluded: false,
                hit_count: 1,
            },
        ];

        let input = "请【人物A】确认[金额1]，并同步给[人物C]和【机构2】。";
        let res = restore_redacted_text_detailed(input, &entries);
        assert_eq!(res.restored_text, "请张三确认50000元，并同步给[人物C]和【机构2】。");
        assert_eq!(res.replaced_count, 2);
        assert_eq!(
            res.remaining_placeholders,
            vec!["[人物C]".to_string(), "【机构2】".to_string()]
        );
    }

    #[test]
    fn toggle_redaction_entry_and_add_custom_term_work() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let b = store
            .import_plain_text("张三 10:01\n项目代号叫北极星，预算50000元", None, Some(true), false)
            .unwrap();
        assert!(b.rendered_output.contains("[人物A]"));
        assert!(b.rendered_output.contains("[金额1]"));

        // Exclude [金额1]
        let updated = store
            .toggle_redaction_entry(&b.batch.id, "[金额1]", true, false)
            .unwrap();
        assert!(updated.rendered_output.contains("50000元"));
        assert!(updated.rendered_output.contains("[人物A]"));

        // Add custom term "北极星"
        let with_custom = store
            .add_custom_redact_term(Some(&b.batch.id), "北极星", false)
            .unwrap()
            .unwrap();
        assert!(!with_custom.rendered_output.contains("北极星"));
        assert!(with_custom.rendered_output.contains("[敏感词1]"));
        // Exclusion of "50000元" should be preserved across rebuild
        assert!(with_custom.rendered_output.contains("50000元"));
    }

    #[test]
    fn parses_wechat_two_line_merged_forward_and_never_redacts_dates_as_speakers() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let transcript = "\
·一夕🐳
2026年12月15日 14:18
刘老师好，我们年后想约一节 AI 课程。

·悟鸣
2026年12月15日 14:19
这个我这边没问题的。

另外实战驱动、轻理论，效果会更好。

·一夕🐳
2026年12月15日 14:20
好的，谢谢 @悟鸣";

        let outcome = store
            .import_plain_text(transcript, None, Some(false), false)
            .unwrap();

        assert_eq!(outcome.batch.messages.len(), 3);
        assert_eq!(outcome.batch.messages[0].speaker.as_deref(), Some("一夕🐳"));
        assert_eq!(
            outcome.batch.messages[0].timestamp.as_deref(),
            Some("2026年12月15日 14:18")
        );
        assert_eq!(
            outcome.batch.messages[0].content,
            "刘老师好，我们年后想约一节 AI 课程。"
        );

        assert_eq!(outcome.batch.messages[1].speaker.as_deref(), Some("悟鸣"));
        assert_eq!(
            outcome.batch.messages[1].timestamp.as_deref(),
            Some("2026年12月15日 14:19")
        );
        assert!(outcome.batch.messages[1].content.contains("这个我这边没问题的。"));
        assert!(outcome.batch.messages[1].content.contains("另外实战驱动"));
        assert!(!outcome.batch.messages[1].content.contains("·一夕"));

        assert_eq!(outcome.batch.messages[2].speaker.as_deref(), Some("一夕🐳"));
        assert_eq!(
            outcome.batch.messages[2].timestamp.as_deref(),
            Some("2026年12月15日 14:20")
        );
        assert_eq!(outcome.batch.messages[2].content, "好的，谢谢 @悟鸣");

        // Verify Markdown formatting: speaker first, timestamp on the right, content below
        assert!(outcome
            .rendered_output
            .contains("**一夕🐳** `2026年12月15日 14:18`\n刘老师好"));
        assert!(outcome
            .rendered_output
            .contains("**悟鸣** `2026年12月15日 14:19`\n这个我这边没问题的。"));

        // Verify redaction maps real speakers (not dates!)
        let redacted = store
            .set_redacted(&outcome.batch.id, true, false)
            .unwrap();
        assert!(redacted
            .batch
            .redaction_map
            .iter()
            .any(|e| e.original == "一夕🐳" && e.placeholder == "[人物A]"));
        assert!(redacted
            .batch
            .redaction_map
            .iter()
            .any(|e| e.original == "悟鸣" && e.placeholder == "[人物B]"));
        assert!(!redacted
            .batch
            .redaction_map
            .iter()
            .any(|e| e.original.contains("2026年12月15日")));
        assert!(redacted
            .rendered_output
            .contains("**[人物A]** `2026年12月15日 14:18`"));
        assert!(redacted.rendered_output.contains("好的，谢谢 @[人物B]"));
    }

    #[test]
    fn parses_single_line_chinese_date_header_and_repairs_legacy_misparsed_batch() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let single_line = "张三 2026年12月15日 10:01\n早上好\n\n李四 12月15日 10:02\n早";
        let outcome = store
            .import_plain_text(single_line, None, Some(false), false)
            .unwrap();
        assert_eq!(outcome.batch.messages.len(), 2);
        assert_eq!(outcome.batch.messages[0].speaker.as_deref(), Some("张三"));
        assert_eq!(
            outcome.batch.messages[0].timestamp.as_deref(),
            Some("2026年12月15日 10:01")
        );
        assert_eq!(outcome.batch.messages[1].speaker.as_deref(), Some("李四"));
        assert_eq!(
            outcome.batch.messages[1].timestamp.as_deref(),
            Some("12月15日 10:02")
        );

        // Simulate a legacy misparsed batch where date was stored as speaker
        let mut legacy = store
            .import_plain_text(
                "·悟鸣\n2026年12月15日 14:22\n第一条消息\n\n·一夕🐳\n2026年12月15日 14:23\n第二条消息",
                None,
                Some(false),
                false,
            )
            .unwrap()
            .batch;
        legacy.messages = vec![ChatMessage {
            id: "legacy-1".to_string(),
            speaker: Some("2026年12月15日".to_string()),
            timestamp: Some("14:22".to_string()),
            content: "第一条消息\n\n·一夕🐳".to_string(),
            selected: true,
            is_noise: false,
            depth: 0,
            parent_id: None,
        }];
        store.save_batch(&legacy).unwrap();

        let repaired = store.get_batch(&legacy.id).unwrap();
        assert_eq!(repaired.messages.len(), 2);
        assert_eq!(repaired.messages[0].speaker.as_deref(), Some("悟鸣"));
        assert_eq!(
            repaired.messages[0].timestamp.as_deref(),
            Some("2026年12月15日 14:22")
        );
        assert_eq!(repaired.messages[1].speaker.as_deref(), Some("一夕🐳"));
        assert_eq!(
            repaired.messages[1].timestamp.as_deref(),
            Some("2026年12月15日 14:23")
        );
        assert!(!repaired
            .redaction_map
            .iter()
            .any(|e| e.original.contains("2026年12月15日")));
    }

    #[test]
    fn sticky_placeholders_do_not_shift_when_merging_or_adding_custom_terms() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let earlier = store
            .import_plain_text(
                "王五 10:00\n报价80000元\n\n张三 10:01\n重复边界消息",
                None,
                Some(true),
                false,
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
        let later = store
            .import_plain_text(
                "张三 10:01\n重复边界消息\n\n李四 10:02\n确认预算50000元",
                None,
                Some(true),
                false,
            )
            .unwrap();

        let orig_zhang = later
            .batch
            .redaction_map
            .iter()
            .find(|e| e.original == "张三")
            .unwrap()
            .placeholder
            .clone();
        let orig_50k = later
            .batch
            .redaction_map
            .iter()
            .find(|e| e.original == "50000元")
            .unwrap()
            .placeholder
            .clone();

        // Merge earlier into later: messages must be chronologically ordered & deduplicated
        let merged = store
            .merge_batches_detailed(&later.batch.id, &earlier.batch.id, false)
            .unwrap();
        assert!(merged.reordered);
        assert_eq!(merged.deduplicated_count, 1);
        assert_eq!(merged.outcome.batch.messages.len(), 3);
        assert_eq!(merged.outcome.batch.messages[0].content, "报价80000元");
        assert_eq!(merged.outcome.batch.messages[1].content, "重复边界消息");
        assert_eq!(merged.outcome.batch.messages[2].content, "确认预算50000元");

        // Target's existing placeholders MUST stay sticky
        let after_zhang = merged
            .outcome
            .batch
            .redaction_map
            .iter()
            .find(|e| e.original == "张三")
            .unwrap()
            .placeholder
            .clone();
        let after_50k = merged
            .outcome
            .batch
            .redaction_map
            .iter()
            .find(|e| e.original == "50000元")
            .unwrap()
            .placeholder
            .clone();
        assert_eq!(orig_zhang, after_zhang);
        assert_eq!(orig_50k, after_50k);
    }

    #[test]
    fn excluding_attachment_hides_it_from_rendered_output() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let zip_path = make_test_zip(
            tmp.path(),
            &[
                ("chat.txt", "张三 10:01\n附件发你了".as_bytes()),
                ("images/quote.png", b"\x89PNG\r\n\x1a\n"),
                ("images/qrcode.png", b"\x89PNG\r\n\x1a\n"),
            ],
        );

        let imported = store
            .import_paths(&[zip_path], None, Some(false), false)
            .unwrap();
        assert_eq!(imported.batch.attachments.len(), 2);
        let qr = imported
            .batch
            .attachments
            .iter()
            .find(|a| a.file_name.contains("qrcode"))
            .unwrap()
            .clone();

        let updated = store
            .set_attachment_selected(&imported.batch.id, &qr.id, false, false)
            .unwrap();
        assert!(updated.rendered_output.contains("quote.png"));
        assert!(!updated.rendered_output.contains("qrcode.png"));
        assert!(updated.rendered_output.contains("附件：1 个"));
    }

    #[test]
    fn skill_sync_preserves_user_modified_file_and_uninstalls_official_only() {
        use crate::skill::{
            check_skill_status_in_home, install_agent_skills_in_home,
            uninstall_agent_skills_in_home,
        };

        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        fs::create_dir_all(home.join(".claude")).unwrap();

        let first = install_agent_skills_in_home(home, false).unwrap();
        assert_eq!(first.installed_paths.len(), 2);
        assert!(first.skipped_user_modified.is_empty());

        // User customizes ~/.claude/skills/wechat-relay/SKILL.md without bootstrap marker
        let claude_skill = home
            .join(".claude")
            .join("skills")
            .join("wechat-relay")
            .join("SKILL.md");
        fs::write(&claude_skill, "# My Custom WeChatRelay Skill\nDo custom summary.").unwrap();

        let status = check_skill_status_in_home(home);
        assert_eq!(status.files.len(), 2);
        assert!(status.files.iter().any(|f| f.user_modified));

        let second = install_agent_skills_in_home(home, false).unwrap();
        assert_eq!(second.installed_paths.len(), 1);
        assert_eq!(second.skipped_user_modified.len(), 1);
        assert!(fs::read_to_string(&claude_skill)
            .unwrap()
            .contains("My Custom WeChatRelay Skill"));

        let removed = uninstall_agent_skills_in_home(home, false).unwrap();
        assert_eq!(removed.removed_paths.len(), 1);
        assert_eq!(removed.preserved_user_modified.len(), 1);
        assert!(claude_skill.exists());
    }

    #[test]
    fn count_batches_and_multi_merge_chronologically() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let b1 = store
            .import_plain_text("张三 10:00\n第一段消息", None, Some(false), false)
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
        let b2 = store
            .import_plain_text(
                "张三 10:00\n第一段消息\n\n李四 10:05\n第二段消息",
                None,
                Some(false),
                false,
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
        let b3 = store
            .import_plain_text("王五 10:10\n第三段消息", None, Some(false), false)
            .unwrap();

        assert_eq!(store.count_batches().unwrap(), 3);

        let merged = store
            .merge_batches_multi(
                &[b1.batch.id.clone(), b3.batch.id.clone(), b2.batch.id.clone()],
                false,
            )
            .unwrap();
        assert_eq!(store.count_batches().unwrap(), 1);
        assert_eq!(merged.deduplicated_count, 1);
        assert_eq!(merged.outcome.batch.messages.len(), 3);
        assert_eq!(merged.outcome.batch.messages[0].content, "第一段消息");
        assert_eq!(merged.outcome.batch.messages[1].content, "第二段消息");
        assert_eq!(merged.outcome.batch.messages[2].content, "第三段消息");
    }

    #[test]
    fn bulk_toggle_attachments_updates_all_selected_flags() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();
        let p1 = tmp.path().join("a.png");
        let p2 = tmp.path().join("b.png");
        fs::write(&p1, b"png1").unwrap();
        fs::write(&p2, b"png2").unwrap();

        let imported = store
            .import_paths(&[p1, p2], None, Some(false), false)
            .unwrap();
        assert_eq!(imported.batch.attachments.len(), 2);
        assert!(imported.batch.attachments.iter().all(|a| a.selected));

        let excluded = store
            .set_attachments_selected_bulk(&imported.batch.id, false, false)
            .unwrap();
        assert!(excluded.batch.attachments.iter().all(|a| !a.selected));

        let included = store
            .set_attachments_selected_bulk(&imported.batch.id, true, false)
            .unwrap();
        assert!(included.batch.attachments.iter().all(|a| a.selected));
    }

    #[test]
    fn relay_feedback_effect_defaults_and_serde_round_trip() {
        let defaults = AppSettings::default();
        assert_eq!(
            defaults.relay_feedback_effect,
            RelayFeedbackEffect::QuantumPortal
        );
        assert!(defaults.relay_feedback_sound);

        let legacy_json = r#"{
            "auto_copy_markdown": true,
            "auto_redact_on_import": false,
            "auto_ocr_images": false,
            "popup_on_import": false,
            "default_format": "markdown",
            "redact_speakers": true,
            "custom_redact_terms": [],
            "auto_install_skill": true
        }"#;
        let parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(
            parsed.relay_feedback_effect,
            RelayFeedbackEffect::QuantumPortal
        );
        assert!(parsed.relay_feedback_sound);

        let cases = [
            (RelayFeedbackEffect::QuantumPortal, "\"quantum_portal\""),
            (RelayFeedbackEffect::DynamicIsland, "\"dynamic_island\""),
            (RelayFeedbackEffect::PaperPlane, "\"paper_plane\""),
            (RelayFeedbackEffect::None, "\"none\""),
        ];
        for (variant, expected_json) in cases {
            let encoded = serde_json::to_string(&variant).unwrap();
            assert_eq!(encoded, expected_json);
            let decoded: RelayFeedbackEffect = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, variant);
        }
    }

    #[test]
    fn parses_nested_wechat_chat_record_with_unindented_continuations_and_formats_all_outputs() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        // Exact real WeChat export structure from batch 20261226-122015-edbdd486
        let transcript = "\
·何世勇
2026年12月26日 18:58
[图片] 微信图片_202612261858_1.jpg

·何世勇
2026年12月26日 18:58
[聊天记录]

    ·弘兆客服10-15669580955
    2026年12月25日 18:57
    客户名称：彩城
处理等级：1+
问题说明：AI扫描生成的染色收货单，数据对应的字段不对，麻烦看下

    ·弘兆客服10-15669580955
    2026年12月25日 18:57
    [图片] 微信图片_202612251857_2.jpg

·何世勇
2026年12月26日 18:58
[图片] 微信图片_202612261858_3.jpg";

        let outcome = store
            .import_plain_text(transcript, None, Some(false), false)
            .unwrap();
        let msgs = &outcome.batch.messages;
        assert_eq!(msgs.len(), 5);

        // Parent [聊天记录]
        assert_eq!(msgs[1].speaker.as_deref(), Some("何世勇"));
        assert_eq!(msgs[1].content, "[聊天记录]");
        assert_eq!(msgs[1].depth, 0);
        assert_eq!(msgs[1].parent_id, None);

        // Nested child 1 (with 0-indent multiline continuations preserved inside nested message)
        assert_eq!(msgs[2].speaker.as_deref(), Some("弘兆客服10-15669580955"));
        assert_eq!(msgs[2].depth, 1);
        assert_eq!(msgs[2].parent_id.as_deref(), Some(msgs[1].id.as_str()));
        assert_eq!(
            msgs[2].content,
            "客户名称：彩城\n处理等级：1+\n问题说明：AI扫描生成的染色收货单，数据对应的字段不对，麻烦看下"
        );

        // Nested child 2 (image inside [聊天记录])
        assert_eq!(msgs[3].speaker.as_deref(), Some("弘兆客服10-15669580955"));
        assert_eq!(msgs[3].depth, 1);
        assert_eq!(msgs[3].parent_id.as_deref(), Some(msgs[1].id.as_str()));
        assert_eq!(msgs[3].content, "[图片] 微信图片_202612251857_2.jpg");

        // Next top-level message returns to depth 0
        assert_eq!(msgs[4].speaker.as_deref(), Some("何世勇"));
        assert_eq!(msgs[4].depth, 0);
        assert_eq!(msgs[4].parent_id, None);

        // Markdown output uses blockquotes for nested messages (no 4-space codeblock)
        let md = render_batch_with_redaction(&outcome.batch, OutputFormat::Markdown, false);
        assert!(md.contains("> **弘兆客服10-15669580955** `2026年12月25日 18:57`\n> 客户名称：彩城\n> 处理等级：1+\n> 问题说明：AI扫描生成的染色收货单，数据对应的字段不对，麻烦看下"));
        assert!(md.contains("> **弘兆客服10-15669580955** `2026年12月25日 18:57`\n> [图片] 微信图片_202612251857_2.jpg"));
        assert!(!md.contains("    ·弘兆客服"));

        // XML output preserves depth, parent_id and kind="chat_record"
        let xml = render_batch_with_redaction(&outcome.batch, OutputFormat::Xml, false);
        assert!(xml.contains("kind=\"chat_record\""));
        assert!(xml.contains("depth=\"1\""));
        assert!(xml.contains(&format!("parent_id=\"{}\"", msgs[1].id)));

        // Plain output normalizes indentation across multiline continuations
        let plain = render_batch_with_redaction(&outcome.batch, OutputFormat::Plain, false);
        assert!(plain.contains("  | 弘兆客服10-15669580955 2026年12月25日 18:57\n  | 客户名称：彩城\n  | 处理等级：1+"));

        // Redaction MUST still map nested speakers to [人物B]
        let redacted = store.set_redacted(&outcome.batch.id, true, false).unwrap();
        assert!(redacted
            .batch
            .redaction_map
            .iter()
            .any(|e| e.original == "弘兆客服10-15669580955" && e.placeholder == "[人物B]"));
        assert!(redacted
            .rendered_output
            .contains("> **[人物B]** `2026年12月25日 18:57`"));
    }

    #[test]
    fn parses_two_level_nested_chat_records_and_dedents_multiline_body() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let transcript = "\
·何世勇
2026年12月26日 18:58
[聊天记录]

    ·弘兆客服10-15669580955
    2026年12月25日 18:58
    [聊天记录]

        ·彩城厂务-陈工
        2026年12月25日 18:40
        字段映射异常补充：
        缸号被填到了备注栏
克重与缩水率两列串位

·悟鸣
2026年12月26日 18:59
收到";

        let outcome = store
            .import_plain_text(transcript, None, Some(false), false)
            .unwrap();
        let msgs = &outcome.batch.messages;
        assert_eq!(msgs.len(), 4);

        assert_eq!(msgs[0].depth, 0);
        assert_eq!(msgs[1].depth, 1);
        assert_eq!(msgs[1].parent_id.as_deref(), Some(msgs[0].id.as_str()));

        assert_eq!(msgs[2].speaker.as_deref(), Some("彩城厂务-陈工"));
        assert_eq!(msgs[2].depth, 2);
        assert_eq!(msgs[2].parent_id.as_deref(), Some(msgs[1].id.as_str()));
        // All lines dedented cleanly (no stray 8-space or 4-space codeblock indent)
        assert_eq!(
            msgs[2].content,
            "字段映射异常补充：\n缸号被填到了备注栏\n克重与缩水率两列串位"
        );
        assert_eq!(msgs[3].depth, 0);
        assert_eq!(msgs[3].parent_id, None);

        let md = render_batch_with_redaction(&outcome.batch, OutputFormat::Markdown, false);
        assert!(md.contains("> > **彩城厂务-陈工** `2026年12月25日 18:40`\n> > 字段映射异常补充：\n> > 缸号被填到了备注栏\n> > 克重与缩水率两列串位"));

        let xml = render_batch_with_redaction(&outcome.batch, OutputFormat::Xml, false);
        assert!(xml.contains("depth=\"2\""));
    }

    #[test]
    fn chat_record_placeholder_never_misclassified_as_speaker() {
        // Edge case: [聊天记录] followed directly by a standalone timestamp line
        let transcript = "\
·何世勇
2026年12月26日 18:58
[聊天记录]
2026年12月25日 18:57
异常无发言人行内容";

        let msgs = crate::parser::parse_transcript(transcript);
        assert!(
            !msgs
                .iter()
                .any(|m| m.speaker.as_deref() == Some("[聊天记录]")),
            "[聊天记录] must never be parsed as a speaker: {msgs:?}"
        );
    }

    #[test]
    fn repairs_legacy_flattened_nested_chat_record_batch_losslessly() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let raw_text = "\
·何世勇
2026年12月26日 18:58
[聊天记录]

    ·弘兆客服10-15669580955
    2026年12月25日 18:57
    客户名称：彩城
处理等级：1+";

        let mut legacy = store
            .import_plain_text(raw_text, None, Some(false), false)
            .unwrap()
            .batch;
        // Simulate pre-fix batch.json where all messages were flattened to depth 0
        legacy.messages = vec![
            ChatMessage {
                id: "old-parent".to_string(),
                speaker: Some("何世勇".to_string()),
                timestamp: Some("2026年12月26日 18:58".to_string()),
                content: "[聊天记录]".to_string(),
                selected: true,
                is_noise: false,
                depth: 0,
                parent_id: None,
            },
            ChatMessage {
                id: "old-child".to_string(),
                speaker: Some("弘兆客服10-15669580955".to_string()),
                timestamp: Some("2026年12月25日 18:57".to_string()),
                content: "客户名称：彩城\n处理等级：1+".to_string(),
                selected: false,
                is_noise: false,
                depth: 0,
                parent_id: None,
            },
        ];
        store.save_batch(&legacy).unwrap();

        let repaired = store.get_batch(&legacy.id).unwrap();
        assert_eq!(repaired.messages.len(), 2);
        assert_eq!(repaired.messages[0].depth, 0);
        assert_eq!(repaired.messages[1].depth, 1);
        assert_eq!(
            repaired.messages[1].parent_id.as_deref(),
            Some(repaired.messages[0].id.as_str())
        );
        // Preserve user's previous selection flag on matching message
        assert!(!repaired.messages[1].selected);
    }

    #[test]
    fn reconciles_missing_wechat_attachments_for_zip_exports() {
        let tmp = TempDir::new().unwrap();
        let store = RelayStore::open_at(tmp.path().join("data")).unwrap();

        let transcript = "\
·何世勇
2026年12月26日 18:58
[图片] 微信图片_202612261858_1.jpg

·何世勇
2026年12月26日 19:00
[文件] 华川染色收货单_王嘉睿.rar

·何世勇
2026年12月26日 19:01
[文件] 刘宁涛染色_周慧.rar

·何世勇
2026年12月26日 19:01
[文件] 万利染厂_周慧.rar

·何世勇
2026年12月26日 19:01
[文件] 彩城染色_陈航飞.rar

·何世勇
2026年12月26日 19:01
[文件] 海川染色-朱小豪.zip

·何世勇
2026年12月26日 19:01
[文件] 晶鑫染色_宗乾昊.rar

·何世勇
2026年12月26日 19:01
[文件] 吴华染色-朱小豪.zip";

        let zip_path = make_test_zip(
            tmp.path(),
            &[
                ("聊天记录.txt", transcript.as_bytes()),
                ("聊天记录内的图片、视频和文件/微信图片_202612261858_1.jpg", b"\xff\xd8\xff"),
                ("聊天记录内的图片、视频和文件/刘宁涛染色_周慧.rar", b"Rar!"),
                ("聊天记录内的图片、视频和文件/万利染厂_周慧.rar", b"Rar!"),
                ("聊天记录内的图片、视频和文件/晶鑫染色_宗乾昊.rar", b"Rar!"),
            ],
        );

        let outcome = store
            .import_paths(&[zip_path], None, Some(false), false)
            .unwrap();

        assert_eq!(outcome.batch.attachments.len(), 4);
        assert_eq!(
            outcome.batch.missing_attachments,
            vec![
                "华川染色收货单_王嘉睿.rar".to_string(),
                "彩城染色_陈航飞.rar".to_string(),
                "海川染色-朱小豪.zip".to_string(),
                "吴华染色-朱小豪.zip".to_string(),
            ]
        );
        assert!(outcome.rendered_output.contains("微信未导出附件提醒（4 个）"));
        assert!(outcome.rendered_output.contains("华川染色收货单_王嘉睿.rar"));

        let xml = render_batch_with_redaction(&outcome.batch, OutputFormat::Xml, false);
        assert!(xml.contains("<missing_attachments count=\"4\""));
        assert!(xml.contains("海川染色-朱小豪.zip"));

        // Plain-text import without files/ZIP must NOT falsely report missing attachments
        let plain_outcome = store
            .import_plain_text(transcript, None, Some(false), false)
            .unwrap();
        assert!(plain_outcome.batch.missing_attachments.is_empty());
    }
}

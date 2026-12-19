import AppKit
import Foundation
import UniformTypeIdentifiers

private struct SharedRelaySettings: Decodable {
    let auto_redact_on_import: Bool?
    let relay_feedback_effect: String?
}

@MainActor
final class ShareViewController: NSViewController {
    private let mainBundleId = "xyz.wumingai.wechatrelay"
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "正在提取微信聊天记录…")
    private let detailLabel = NSTextField(wrappingLabelWithString: "即将送入 WeChatRelay 处理")
    private let workbenchButton = NSButton(title: "打开工作台脱敏", target: nil, action: nil)
    private let closeButton = NSButton(title: "完成", target: nil, action: nil)
    private var autoDismissTask: Task<Void, Never>?

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 396, height: 158))
        container.wantsLayer = true

        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: "WeChatRelay")
        iconView.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 22, weight: .medium)
        iconView.contentTintColor = .systemGreen

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = .systemFont(ofSize: 14, weight: .semibold)
        titleLabel.lineBreakMode = .byTruncatingTail

        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.font = .systemFont(ofSize: 12)
        detailLabel.textColor = .secondaryLabelColor
        detailLabel.maximumNumberOfLines = 3

        workbenchButton.translatesAutoresizingMaskIntoConstraints = false
        workbenchButton.bezelStyle = .rounded
        workbenchButton.controlSize = .small
        workbenchButton.keyEquivalent = "\r"
        workbenchButton.target = self
        workbenchButton.action = #selector(openWorkbench)
        workbenchButton.isHidden = true

        closeButton.translatesAutoresizingMaskIntoConstraints = false
        closeButton.bezelStyle = .rounded
        closeButton.controlSize = .small
        closeButton.target = self
        closeButton.action = #selector(closeExtension)
        closeButton.isHidden = true

        container.addSubview(iconView)
        container.addSubview(titleLabel)
        container.addSubview(detailLabel)
        container.addSubview(workbenchButton)
        container.addSubview(closeButton)

        NSLayoutConstraint.activate([
            iconView.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
            iconView.topAnchor.constraint(equalTo: container.topAnchor, constant: 20),
            iconView.widthAnchor.constraint(equalToConstant: 26),
            iconView.heightAnchor.constraint(equalToConstant: 26),

            titleLabel.leadingAnchor.constraint(equalTo: iconView.trailingAnchor, constant: 12),
            titleLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
            titleLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 18),

            detailLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            detailLabel.trailingAnchor.constraint(equalTo: titleLabel.trailingAnchor),
            detailLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 5),

            closeButton.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16),
            closeButton.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -12),

            workbenchButton.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -8),
            workbenchButton.bottomAnchor.constraint(equalTo: closeButton.bottomAnchor)
        ])

        self.view = container
        self.preferredContentSize = NSSize(width: 396, height: 158)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { [weak self] in
            await self?.handleIncomingItems()
        }
    }

    @objc private func closeExtension() {
        autoDismissTask?.cancel()
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
    }

    @objc private func openWorkbench() {
        autoDismissTask?.cancel()
        if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: mainBundleId) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: config)
        }
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
    }

    private func isMainAppRunning() -> Bool {
        !NSRunningApplication.runningApplications(withBundleIdentifier: mainBundleId).isEmpty
    }

    private func loadSharedSettings() -> SharedRelaySettings? {
        guard let root = try? sharedRelayRootDirectory() else { return nil }
        let settingsURL = root.appendingPathComponent("settings.json")
        guard let data = try? Data(contentsOf: settingsURL),
              let decoded = try? JSONDecoder().decode(SharedRelaySettings.self, from: data) else {
            return nil
        }
        return decoded
    }

    private func handleIncomingItems() async {
        guard let inputItems = extensionContext?.inputItems as? [NSExtensionItem] else {
            showFailure("未收到微信转发内容")
            return
        }
        let providers = inputItems.flatMap { $0.attachments ?? [] }
        guard !providers.isEmpty else {
            showFailure("未收到有效附件或文本")
            return
        }

        do {
            let inbox = try sharedInboxDirectory()
            var stagedFiles: [URL] = []
            var plainTexts: [String] = []

            for provider in providers {
                if let url = try await copySharedFile(from: provider, into: inbox) {
                    stagedFiles.append(url)
                    continue
                }
                if let text = try await loadPlainText(from: provider) {
                    let tmpURL = inbox.appendingPathComponent(".tmp-\(UUID().uuidString).txt")
                    let dstURL = inbox.appendingPathComponent("wechat-text-\(UUID().uuidString).txt")
                    try text.write(to: tmpURL, atomically: true, encoding: .utf8)
                    try FileManager.default.moveItem(at: tmpURL, to: dstURL)
                    plainTexts.append(text)
                }
            }

            guard !stagedFiles.isEmpty || !plainTexts.isEmpty else {
                throw RelayZipError.emptyArchive
            }

            let mainRunning = isMainAppRunning()
            let sharedSettings = loadSharedSettings()
            let autoRedact = sharedSettings?.auto_redact_on_import ?? false

            // When main app is running OR auto_redact_on_import is enabled,
            // never overwrite clipboard with unredacted text and avoid redundant SharedExports extraction.
            if mainRunning || autoRedact {
                let effect = sharedSettings?.relay_feedback_effect ?? "quantum_portal"
                if mainRunning && effect != "none" {
                    showFastHandoff()
                    autoDismissTask = Task { [weak self] in
                        try? await Task.sleep(nanoseconds: 120_000_000)
                        guard !Task.isCancelled else { return }
                        self?.closeExtension()
                    }
                    return
                }
                showHandedOffToWorkbench(mainRunning: mainRunning, autoRedact: autoRedact)
                if mainRunning {
                    autoDismissTask = Task { [weak self] in
                        try? await Task.sleep(nanoseconds: 2_400_000_000)
                        guard !Task.isCancelled else { return }
                        self?.closeExtension()
                    }
                }
                return
            }

            // Main app is closed AND auto-redact is off: keep zero-RAM direct clipboard formatting,
            // and honestly label clipboard content as unredacted original text.
            let extractRoot = try sharedExtractedDirectory()
            cleanupStaleSharedExports(in: extractRoot, maxAgeSeconds: 24 * 3600)

            let formatted: (markdown: String, charCount: Int, attachmentCount: Int)
            if !stagedFiles.isEmpty {
                let batchDir = extractRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
                try FileManager.default.createDirectory(at: batchDir, withIntermediateDirectories: true)
                var extractedFiles: [URL] = []
                for fileURL in stagedFiles {
                    if fileURL.pathExtension.lowercased() == "zip" {
                        let items = try RelayZipExtractor.extract(archiveURL: fileURL, to: batchDir)
                        extractedFiles.append(contentsOf: items)
                    } else {
                        let dst = batchDir.appendingPathComponent(fileURL.lastPathComponent)
                        try FileManager.default.copyItem(at: fileURL, to: dst)
                        extractedFiles.append(dst)
                    }
                }
                formatted = RelayMarkdownFormatter.formatFiles(extractedFiles)
            } else {
                formatted = RelayMarkdownFormatter.formatPlainText(plainTexts.joined(separator: "\n\n"))
            }

            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            pasteboard.setString(formatted.markdown, forType: .string)

            let meta = formatted.attachmentCount > 0
                ? "（\(formatted.charCount) 字 · \(formatted.attachmentCount) 附件）"
                : "（\(formatted.charCount) 字）"
            showRawCopiedSuccess(meta: meta)

            autoDismissTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 3_600_000_000)
                guard !Task.isCancelled else { return }
                self?.closeExtension()
            }
        } catch {
            showFailure(error.localizedDescription)
        }
    }

    private func showFastHandoff() {
        iconView.image = NSImage(
            systemSymbolName: "paperplane.fill",
            accessibilityDescription: "已交给 WeChatRelay 处理"
        )
        iconView.contentTintColor = .systemGreen
        titleLabel.stringValue = "已交给 WeChatRelay 处理…"
        detailLabel.stringValue = "正在桌面播放转发反馈并写入剪贴板"
        workbenchButton.isHidden = true
        closeButton.isHidden = true
    }

    private func showHandedOffToWorkbench(mainRunning: Bool, autoRedact: Bool) {
        iconView.image = NSImage(
            systemSymbolName: autoRedact ? "lock.shield.fill" : "checkmark.circle.fill",
            accessibilityDescription: "已送入工作台"
        )
        iconView.contentTintColor = .systemGreen
        if mainRunning {
            titleLabel.stringValue = autoRedact
                ? "已送入后台自动脱敏并复制"
                : "已送入后台整理并复制"
            detailLabel.stringValue = autoRedact
                ? "WeChatRelay 正在本地脱敏并写入剪贴板，可直接 ⌘V 粘贴给 AI。"
                : "WeChatRelay 正在本地整理为 Markdown 并写入剪贴板，可直接 ⌘V。"
            workbenchButton.isHidden = false
            closeButton.isHidden = false
        } else {
            titleLabel.stringValue = "已开启自动脱敏 · 未复制原文"
            detailLabel.stringValue = "后台未运行，为保护隐私暂未写入剪贴板。点下方按钮打开工作台即可本地脱敏；开启菜单栏常驻可秒级静默处理。"
            workbenchButton.isHidden = false
            closeButton.isHidden = false
        }
    }

    private func showRawCopiedSuccess(meta: String) {
        iconView.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: "成功")
        iconView.contentTintColor = .systemGreen
        titleLabel.stringValue = "原文已复制（未脱敏）\(meta)"
        detailLabel.stringValue = "可直接 ⌘V 粘贴；如需脱敏后再发给 AI，请点击「打开工作台（脱敏）」。"
        workbenchButton.isHidden = false
        closeButton.isHidden = false
    }

    private func showFailure(_ message: String) {
        iconView.image = NSImage(systemSymbolName: "exclamationmark.triangle.fill", accessibilityDescription: "失败")
        iconView.contentTintColor = .systemOrange
        titleLabel.stringValue = "提取失败"
        detailLabel.stringValue = message
        closeButton.title = "关闭"
        closeButton.isHidden = false
    }

    private func sharedRelayRootDirectory() throws -> URL {
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let root = appSupport.appendingPathComponent("WeChatRelay", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func sharedInboxDirectory() throws -> URL {
        let inbox = try sharedRelayRootDirectory().appendingPathComponent("inbox", isDirectory: true)
        try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        return inbox
    }

    private func sharedExtractedDirectory() throws -> URL {
        let dir = try sharedRelayRootDirectory().appendingPathComponent("SharedExports", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func cleanupStaleSharedExports(in root: URL, maxAgeSeconds: TimeInterval) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let now = Date()
        for item in items {
            if let values = try? item.resourceValues(forKeys: [.contentModificationDateKey]),
               let modified = values.contentModificationDate,
               now.timeIntervalSince(modified) >= maxAgeSeconds {
                try? fm.removeItem(at: item)
            }
        }
    }

    private func copySharedFile(from provider: NSItemProvider, into inbox: URL) async throws -> URL? {
        let preferred = [
            UTType.zip.identifier,
            UTType.fileURL.identifier,
            UTType.image.identifier
        ]
        for typeId in preferred where provider.hasItemConformingToTypeIdentifier(typeId) {
            let copied: URL? = try await withCheckedThrowingContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
                    if let error {
                        continuation.resume(throwing: error)
                        return
                    }
                    guard let url else {
                        continuation.resume(returning: nil)
                        return
                    }
                    let baseName = url.lastPathComponent.isEmpty ? "wechat-export.zip" : url.lastPathComponent
                    let tmpURL = inbox.appendingPathComponent(".tmp-\(UUID().uuidString)-\(baseName)")
                    let dstURL = inbox.appendingPathComponent("\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(6))-\(baseName)")
                    do {
                        try FileManager.default.copyItem(at: url, to: tmpURL)
                        try FileManager.default.moveItem(at: tmpURL, to: dstURL)
                        continuation.resume(returning: dstURL)
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }
            if let copied { return copied }
        }
        return nil
    }

    private func loadPlainText(from provider: NSItemProvider) async throws -> String? {
        let typeId = UTType.plainText.identifier
        guard provider.hasItemConformingToTypeIdentifier(typeId) else { return nil }
        return try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: typeId, options: nil) { item, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                if let s = item as? String {
                    continuation.resume(returning: s)
                } else if let attr = item as? NSAttributedString {
                    continuation.resume(returning: attr.string)
                } else if let data = item as? Data, let s = String(data: data, encoding: .utf8) {
                    continuation.resume(returning: s)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }
}

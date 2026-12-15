import AppKit
import Foundation
import UniformTypeIdentifiers

@MainActor
final class ShareViewController: NSViewController {
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "正在提取微信聊天记录…")
    private let detailLabel = NSTextField(wrappingLabelWithString: "即将生成 Markdown 并复制到剪贴板")
    private let workbenchButton = NSButton(title: "打开工作台（脱敏）", target: nil, action: nil)
    private let closeButton = NSButton(title: "完成", target: nil, action: nil)
    private var autoDismissTask: Task<Void, Never>?

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 380, height: 132))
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
        self.preferredContentSize = NSSize(width: 380, height: 132)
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
        let bundleId = "xyz.wumingai.wechatrelay"
        if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: config)
        }
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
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
            let extractRoot = try sharedExtractedDirectory()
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

            // Format Markdown & immediately write to system clipboard (works even when main app is closed)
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
            } else if !plainTexts.isEmpty {
                formatted = RelayMarkdownFormatter.formatPlainText(plainTexts.joined(separator: "\n\n"))
            } else {
                throw RelayZipError.emptyArchive
            }

            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            pasteboard.setString(formatted.markdown, forType: .string)

            let meta = formatted.attachmentCount > 0
                ? "（\(formatted.charCount) 字 · \(formatted.attachmentCount) 附件）"
                : "（\(formatted.charCount) 字）"
            showSuccess(meta: meta)

            autoDismissTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 3_600_000_000)
                guard !Task.isCancelled else { return }
                self?.closeExtension()
            }
        } catch {
            showFailure(error.localizedDescription)
        }
    }

    private func showSuccess(meta: String) {
        iconView.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: "成功")
        iconView.contentTintColor = .systemGreen
        titleLabel.stringValue = "已复制 Markdown 到剪贴板\(meta)"
        detailLabel.stringValue = "可在任意智能体软件直接 ⌘V 粘贴，也可直接说：「根据刚才转发的微信聊天，帮我…」"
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

    private func sharedInboxDirectory() throws -> URL {
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let inbox = appSupport
            .appendingPathComponent("WeChatRelay", isDirectory: true)
            .appendingPathComponent("inbox", isDirectory: true)
        try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        return inbox
    }

    private func sharedExtractedDirectory() throws -> URL {
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let dir = appSupport
            .appendingPathComponent("WeChatRelay", isDirectory: true)
            .appendingPathComponent("SharedExports", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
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

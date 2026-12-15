import AppKit
import Foundation
import UniformTypeIdentifiers

@MainActor
final class ShareViewController: NSViewController {
    private let titleLabel = NSTextField(labelWithString: "正在导入到 WeChatRelay…")
    private let detailLabel = NSTextField(wrappingLabelWithString: "即将自动格式化为 Markdown 并写入剪贴板")

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: 100))
        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = .systemFont(ofSize: 14, weight: .semibold)
        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.font = .systemFont(ofSize: 12)
        detailLabel.textColor = .secondaryLabelColor

        container.addSubview(titleLabel)
        container.addSubview(detailLabel)

        NSLayoutConstraint.activate([
            titleLabel.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 18),
            titleLabel.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -18),
            titleLabel.topAnchor.constraint(equalTo: container.topAnchor, constant: 20),

            detailLabel.leadingAnchor.constraint(equalTo: titleLabel.leadingAnchor),
            detailLabel.trailingAnchor.constraint(equalTo: titleLabel.trailingAnchor),
            detailLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 6)
        ])

        self.view = container
        self.preferredContentSize = NSSize(width: 320, height: 100)
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        Task { [weak self] in
            await self?.handleIncomingItems()
        }
    }

    private func handleIncomingItems() async {
        guard let inputItems = extensionContext?.inputItems as? [NSExtensionItem] else {
            finish(with: "未收到微信转发内容")
            return
        }
        let providers = inputItems.flatMap { $0.attachments ?? [] }
        guard !providers.isEmpty else {
            finish(with: "未收到有效附件")
            return
        }

        do {
            let inbox = try sharedInboxDirectory()
            var droppedCount = 0

            for provider in providers {
                if let url = try await copySharedFile(from: provider, into: inbox) {
                    droppedCount += 1
                    _ = url
                    continue
                }
                if let text = try await loadPlainText(from: provider) {
                    let tempName = ".tmp-\(UUID().uuidString).txt"
                    let finalName = "wechat-text-\(UUID().uuidString).txt"
                    let tmpURL = inbox.appendingPathComponent(tempName)
                    let dstURL = inbox.appendingPathComponent(finalName)
                    try text.write(to: tmpURL, atomically: true, encoding: .utf8)
                    try FileManager.default.moveItem(at: tmpURL, to: dstURL)
                    droppedCount += 1
                }
            }

            if droppedCount > 0 {
                launchMainApp()
                titleLabel.stringValue = "已发送到 WeChatRelay"
                detailLabel.stringValue = "主应用已接管：自动复制 Markdown 并可一键脱敏"
                try? await Task.sleep(nanoseconds: 550_000_000)
            } else {
                titleLabel.stringValue = "未识别的内容格式"
                detailLabel.stringValue = "请在微信中多选消息后使用合并转发"
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        } catch {
            titleLabel.stringValue = "导入失败"
            detailLabel.stringValue = error.localizedDescription
            try? await Task.sleep(nanoseconds: 1_200_000_000)
        }

        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
    }

    private func finish(with message: String) {
        titleLabel.stringValue = message
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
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
            if let copied {
                return copied
            }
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

    private func launchMainApp() {
        let bundleId = "xyz.wumingai.wechatrelay"
        if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: config)
        }
    }
}

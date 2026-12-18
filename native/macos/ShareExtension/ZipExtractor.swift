import Compression
import Foundation

enum RelayZipError: LocalizedError {
    case unreadableArchive
    case invalidArchiveFormat
    case unsupportedCompressionMethod(UInt16)
    case decompressionFailed(String)
    case emptyArchive

    var errorDescription: String? {
        switch self {
        case .unreadableArchive: return "无法读取分享的压缩包"
        case .invalidArchiveFormat: return "分享的文件不是有效的 ZIP 归档"
        case .unsupportedCompressionMethod(let m): return "不支持的压缩方式（\(m)）"
        case .decompressionFailed(let name): return "解压失败：\(name)"
        case .emptyArchive: return "压缩包内没有可提取的内容"
        }
    }
}

enum RelayZipExtractor {
    private static let eocdSig: UInt32 = 0x0605_4B50
    private static let cdSig: UInt32 = 0x0201_4B50
    private static let localSig: UInt32 = 0x0403_4B50

    static func extract(archiveURL: URL, to destDir: URL) throws -> [URL] {
        guard let data = try? Data(contentsOf: archiveURL) else {
            throw RelayZipError.unreadableArchive
        }
        guard data.count >= 22 else { throw RelayZipError.invalidArchiveFormat }

        let eocdOffset = try findEOCD(in: data)
        let entryCount = Int(data.readLE(UInt16.self, at: eocdOffset + 10))
        let cdSize = Int(data.readLE(UInt32.self, at: eocdOffset + 12))
        let cdOffset = Int(data.readLE(UInt32.self, at: eocdOffset + 16))
        guard cdOffset >= 0, cdSize >= 0, cdOffset + cdSize <= data.count else {
            throw RelayZipError.invalidArchiveFormat
        }

        let fm = FileManager.default
        try fm.createDirectory(at: destDir, withIntermediateDirectories: true)
        let canonicalDest = destDir.standardizedFileURL

        var cursor = cdOffset
        var extracted: [URL] = []

        for _ in 0..<entryCount {
            guard cursor + 46 <= cdOffset + cdSize,
                  data.readLE(UInt32.self, at: cursor) == cdSig else {
                throw RelayZipError.invalidArchiveFormat
            }
            let method = data.readLE(UInt16.self, at: cursor + 10)
            let compSize = Int(data.readLE(UInt32.self, at: cursor + 20))
            let uncompSize = Int(data.readLE(UInt32.self, at: cursor + 24))
            let nameLen = Int(data.readLE(UInt16.self, at: cursor + 28))
            let extraLen = Int(data.readLE(UInt16.self, at: cursor + 30))
            let commentLen = Int(data.readLE(UInt16.self, at: cursor + 32))
            let localOffset = Int(data.readLE(UInt32.self, at: cursor + 42))

            let nameStart = cursor + 46
            let nameEnd = nameStart + nameLen
            guard nameEnd <= cdOffset + cdSize else { throw RelayZipError.invalidArchiveFormat }
            let rawName = decodeFileName(data.subdata(in: nameStart..<nameEnd))
            cursor = nameEnd + extraLen + commentLen

            guard let relPath = sanitizePath(rawName) else { continue }
            let payload = try extractPayload(
                from: data,
                localOffset: localOffset,
                method: method,
                compSize: compSize,
                uncompSize: uncompSize,
                entryName: relPath
            )

            let outURL = canonicalDest.appendingPathComponent(relPath).standardizedFileURL
            guard outURL.path.hasPrefix(canonicalDest.path + "/") else { continue }
            try fm.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try payload.write(to: outURL, options: .atomic)
            extracted.append(outURL)
        }

        if extracted.isEmpty { throw RelayZipError.emptyArchive }
        return extracted.sorted { $0.path < $1.path }
    }

    private static func findEOCD(in data: Data) throws -> Int {
        let minOffset = max(0, data.count - 65_557)
        var offset = data.count - 22
        while offset >= minOffset {
            if data.readLE(UInt32.self, at: offset) == eocdSig { return offset }
            offset -= 1
        }
        throw RelayZipError.invalidArchiveFormat
    }

    private static func extractPayload(
        from data: Data,
        localOffset: Int,
        method: UInt16,
        compSize: Int,
        uncompSize: Int,
        entryName: String
    ) throws -> Data {
        guard localOffset >= 0, localOffset + 30 <= data.count,
              data.readLE(UInt32.self, at: localOffset) == localSig else {
            throw RelayZipError.invalidArchiveFormat
        }
        let localNameLen = Int(data.readLE(UInt16.self, at: localOffset + 26))
        let localExtraLen = Int(data.readLE(UInt16.self, at: localOffset + 28))
        let start = localOffset + 30 + localNameLen + localExtraLen
        let end = start + compSize
        guard start >= 0, end <= data.count else { throw RelayZipError.invalidArchiveFormat }
        let compressed = data.subdata(in: start..<end)

        switch method {
        case 0: return compressed
        case 8:
            if uncompSize == 0 && compressed.isEmpty { return Data() }
            return try inflate(compressed, expectedSize: max(uncompSize, compressed.count * 4), name: entryName)
        default:
            throw RelayZipError.unsupportedCompressionMethod(method)
        }
    }

    private static func inflate(_ compressed: Data, expectedSize: Int, name: String) throws -> Data {
        var capacity = max(expectedSize, 1024)
        for _ in 0..<6 {
            var dst = Data(count: capacity)
            let count: Int = dst.withUnsafeMutableBytes { dstBuf in
                compressed.withUnsafeBytes { srcBuf in
                    guard let d = dstBuf.bindMemory(to: UInt8.self).baseAddress,
                          let s = srcBuf.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                    return compression_decode_buffer(d, capacity, s, compressed.count, nil, COMPRESSION_ZLIB)
                }
            }
            if count > 0 && count < capacity {
                dst.count = count
                return dst
            }
            if count == 0 { throw RelayZipError.decompressionFailed(name) }
            capacity *= 2
        }
        throw RelayZipError.decompressionFailed(name)
    }

    private static func decodeFileName(_ data: Data) -> String {
        if let s = String(data: data, encoding: .utf8) { return s }
        let gb = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
        if let s = String(data: data, encoding: String.Encoding(rawValue: gb)) { return s }
        return String(decoding: data, as: UTF8.self)
    }

    private static func sanitizePath(_ rawName: String) -> String? {
        let norm = rawName.replacingOccurrences(of: "\\", with: "/")
        guard !norm.isEmpty, !norm.hasSuffix("/"), !norm.hasPrefix("/") else { return nil }
        let parts = norm.split(separator: "/").map(String.init)
        guard !parts.isEmpty, !parts.contains(".."), !parts.contains(".") else { return nil }
        if parts.first == "__MACOSX" || parts.last == ".DS_Store" || (parts.last?.hasPrefix("._") == true) {
            return nil
        }
        return parts.joined(separator: "/")
    }
}

private extension Data {
    func readLE<T: FixedWidthInteger>(_ type: T.Type, at offset: Int) -> T {
        var value: T = 0
        let size = MemoryLayout<T>.size
        for i in 0..<size {
            value |= T(self[offset + i]) << (i * 8)
        }
        return value
    }
}

enum RelayMarkdownFormatter {
    private static let textExts: Set<String> = ["txt", "md", "markdown", "log", "json", "csv"]
    private static let imageExts: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tiff", "tif"]
    private static let videoExts: Set<String> = ["mp4", "mov", "m4v", "avi", "mkv", "webm"]
    private static let audioExts: Set<String> = ["mp3", "m4a", "wav", "aac", "amr", "silk", "ogg", "flac"]

    static func formatFiles(_ files: [URL]) -> (markdown: String, charCount: Int, attachmentCount: Int) {
        var textFiles: [URL] = []
        var attachments: [URL] = []
        for url in files {
            if textExts.contains(url.pathExtension.lowercased()) {
                textFiles.append(url)
            } else {
                attachments.append(url)
            }
        }
        textFiles.sort { a, b in
            let pa = a.pathExtension.lowercased() == "txt" ? 0 : 1
            let pb = b.pathExtension.lowercased() == "txt" ? 0 : 1
            return pa != pb ? pa < pb : a.path < b.path
        }
        attachments.sort { $0.path < $1.path }

        let bodies: [(String, String)] = textFiles.compactMap { url in
            guard let raw = decodeText(url) else { return nil }
            let cleaned = cleanText(raw)
            return cleaned.isEmpty ? nil : (url.lastPathComponent, cleaned)
        }

        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        let nowStr = formatter.string(from: Date())

        var sections: [String] = []
        sections.append("# 微信聊天记录（\(nowStr)）\n\n> 附件：\(attachments.count) 个｜来源：WeChatRelay")

        if bodies.count == 1 {
            sections.append(bodies[0].1)
        } else if bodies.count > 1 {
            sections.append(bodies.map { "### \($0.0)\n\($0.1)" }.joined(separator: "\n\n"))
        }

        if !attachments.isEmpty {
            let lines = attachments.map { url -> String in
                let ext = url.pathExtension.lowercased()
                let label = imageExts.contains(ext) ? "图片" : videoExts.contains(ext) ? "视频" : audioExts.contains(ext) ? "音频" : "文件"
                let safePath = collapseHomePrefix(url.path)
                return "- [\(label)] `\(safePath)`"
            }
            sections.append("---\n\n### 附件（本地路径）\n" + lines.joined(separator: "\n"))
        }

        let md = sections.joined(separator: "\n\n")
        return (md, md.count, attachments.count)
    }

    static func formatPlainText(_ raw: String) -> (markdown: String, charCount: Int, attachmentCount: Int) {
        let cleaned = cleanText(raw)
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        let nowStr = formatter.string(from: Date())
        let md = "# 微信聊天记录（\(nowStr)）\n\n\(cleaned)"
        return (md, md.count, 0)
    }

    private static func decodeText(_ url: URL) -> String? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        if let s = String(data: data, encoding: .utf8) { return s }
        if let s = String(data: data, encoding: .utf16) { return s }
        let gb = CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
        if let s = String(data: data, encoding: String.Encoding(rawValue: gb)) { return s }
        return String(decoding: data, as: UTF8.self)
    }

    private static func collapseHomePrefix(_ rawPath: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if !home.isEmpty && rawPath.hasPrefix(home) {
            let rest = String(rawPath.dropFirst(home.count))
            if rest.isEmpty || rest.hasPrefix("/") {
                return "~\(rest)"
            }
        }
        if rawPath.hasPrefix("/Users/") {
            let after = rawPath.dropFirst("/Users/".count)
            if let slashIdx = after.firstIndex(of: "/") {
                return "~\(after[slashIdx...])"
            }
        }
        return rawPath
    }

    private static func isNoiseLine(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return false }
        let exact: Set<String> = ["[动画表情]", "[表情]", "[Sticker]", "[Emoji]"]
        if exact.contains(t) { return true }
        return t.contains("撤回了一条消息") || t.contains("拍了拍")
    }

    private static func cleanText(_ raw: String) -> String {
        var text = raw
        if text.hasPrefix("\u{FEFF}") { text.removeFirst() }
        text = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let filteredLines = text.components(separatedBy: "\n").filter { !isNoiseLine($0) }
        text = filteredLines.joined(separator: "\n")
        while text.contains("\n\n\n") {
            text = text.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

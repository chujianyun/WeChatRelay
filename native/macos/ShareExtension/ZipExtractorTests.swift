import Foundation

@main
struct ZipExtractorTests {
    static var failures: [String] = []

    static func expect(_ condition: Bool, _ message: String) {
        if !condition {
            failures.append(message)
            fputs("FAIL: \(message)\n", stderr)
        }
    }

    static func main() throws {
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory.appendingPathComponent("WeChatRelaySwiftTest-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempRoot) }

        // Test 1: Nested [聊天记录] with 4-space header & 0-space continuations must render as Markdown blockquotes (not 4-space code blocks)
        let realTranscript = """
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

    ·弘兆客服10-15669580955
    2026年12月25日 18:58
    [聊天记录]

        ·彩城厂务-陈工
        2026年12月25日 18:40
        字段映射异常补充：
缸号被填到了备注栏

·何世勇
2026年12月26日 19:00
[文件] 华川染色收货单_王嘉睿.rar

·何世勇
2026年12月26日 19:01
[文件] 刘宁涛染色_周慧.rar
"""

        let txtURL = tempRoot.appendingPathComponent("聊天记录.txt")
        let img1URL = tempRoot.appendingPathComponent("微信图片_202612261858_1.jpg")
        let img2URL = tempRoot.appendingPathComponent("微信图片_202612251857_2.jpg")
        let rarURL = tempRoot.appendingPathComponent("刘宁涛染色_周慧.rar")
        try realTranscript.write(to: txtURL, atomically: true, encoding: .utf8)
        try Data([0xFF, 0xD8, 0xFF]).write(to: img1URL)
        try Data([0xFF, 0xD8, 0xFF]).write(to: img2URL)
        try Data("Rar!".utf8).write(to: rarURL)

        let formatted = RelayMarkdownFormatter.formatFiles([txtURL, img1URL, img2URL, rarURL])
        let md = formatted.markdown

        expect(
            !md.contains("\n    ·弘兆客服10-15669580955"),
            "Nested 4-space header must not remain as a Markdown indented code block"
        )
        expect(
            md.contains("> **弘兆客服10-15669580955** `2026年12月25日 18:57`\n> 客户名称：彩城\n> 处理等级：1+\n> 问题说明：AI扫描生成的染色收货单，数据对应的字段不对，麻烦看下"),
            "L1 nested message and 0-indent continuations must be formatted as > blockquotes"
        )
        expect(
            md.contains("> > **彩城厂务-陈工** `2026年12月25日 18:40`\n> > 字段映射异常补充：\n> > 缸号被填到了备注栏"),
            "L2 nested message must be formatted as > > nested blockquotes"
        )
        expect(
            md.contains("微信未导出附件提醒") && md.contains("华川染色收货单_王嘉睿.rar"),
            "Missing WeChat file reference must be surfaced in ShareExtension direct Markdown output"
        )

        // Test 2: Sandboxed container path must NOT collapse away Containers/.../Data into nonexistent ~/Library/Application Support/...
        // Directly pass sandboxed homeDirectoryForCurrentUser (".../Containers/.../Data") to reproduce the real App Sandbox environment deterministically!
        let fakeSandboxHome = "/Users/wuming/Library/Containers/xyz.wumingai.wechatrelay.ShareExtension/Data"
        let fakeContainerPath = "\(fakeSandboxHome)/Library/Application Support/WeChatRelay/SharedExports/A473A767-5F36-4BBD-8FE1-77AA063F2553/聊天记录内的图片、视频和文件/微信图片_202612251857_2.jpg"
        let collapsed = RelayMarkdownFormatter.collapseHomePrefix(fakeContainerPath, currentHome: fakeSandboxHome)
        expect(
            collapsed == "~/Library/Containers/xyz.wumingai.wechatrelay.ShareExtension/Data/Library/Application Support/WeChatRelay/SharedExports/A473A767-5F36-4BBD-8FE1-77AA063F2553/聊天记录内的图片、视频和文件/微信图片_202612251857_2.jpg",
            "Sandbox container attachment path must preserve ~/Library/Containers/.../Data/..., got: \(collapsed)"
        )
        expect(
            !collapsed.hasPrefix("~/Library/Application Support/WeChatRelay/SharedExports/"),
            "Sandbox container path must NEVER collapse to nonexistent ~/Library/Application Support/WeChatRelay/SharedExports/..."
        )

        if failures.isEmpty {
            print("ALL SWIFT TESTS PASSED (6 assertions)")
            exit(0)
        } else {
            fputs("SWIFT TESTS FAILED: \(failures.count) failure(s)\n", stderr)
            exit(1)
        }
    }
}

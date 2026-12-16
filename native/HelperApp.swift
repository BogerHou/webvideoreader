import AppKit

final class HelperApp: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var titleLabel = NSTextField(labelWithString: "正在检查本机环境…")
    private var detailLabel = NSTextField(wrappingLabelWithString: "")
    private var engineLabel = NSTextField(labelWithString: "")
    private var dataLabel = NSTextField(wrappingLabelWithString: "")
    private var message = NSTextField(wrappingLabelWithString: "首次打开完成安装，以后直接使用 Chrome 侧栏。")
    private var extensionField = NSTextField()
    private var installButton: NSButton!
    private var restartButton: NSButton!
    private var uninstallButton: NSButton!
    private var busy = false
    private var selectedProject: String?
    private var latest: [String: Any] = [:]
    private var engineURL: URL { Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/ReaderEngine.app/Contents/MacOS/ReaderEngine") }
    private let green = NSColor(calibratedRed: 0.27, green: 0.69, blue: 0.51, alpha: 1)

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let root = NSMenuItem(); let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出视频文字稿助手", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        root.submenu = appMenu; menu.addItem(root)
        let edit = NSMenuItem(); let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.submenu = editMenu; menu.addItem(edit); NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 630, height: 615), styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "视频文字稿助手"; window.isReleasedWhenClosed = false; window.center()
        let content = window.contentView!
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false; content.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 30), stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -30), stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 28)])
        let heading = NSTextField(labelWithString: "视频文字稿 · 本机助手")
        heading.font = .systemFont(ofSize: 24, weight: .semibold); stack.addArrangedSubview(heading)
        let intro = NSTextField(wrappingLabelWithString: "连接这台 Mac，让文字稿在浏览器里随时可用。")
        intro.textColor = .secondaryLabelColor; stack.addArrangedSubview(intro)
        titleLabel.font = .systemFont(ofSize: 17, weight: .medium); stack.addArrangedSubview(titleLabel)
        detailLabel.textColor = .secondaryLabelColor; detailLabel.font = .systemFont(ofSize: 13)
        stack.addArrangedSubview(detailLabel); detailLabel.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let actions = NSStackView(); actions.orientation = .horizontal; actions.spacing = 10
        installButton = button("完成安装并连接", #selector(install)); installButton.bezelColor = green; installButton.keyEquivalent = "\r"
        restartButton = button("重启服务", #selector(restart)); actions.addArrangedSubview(installButton); actions.addArrangedSubview(restartButton)
        actions.addArrangedSubview(button("刷新状态", #selector(refresh))); stack.addArrangedSubview(actions)
        message.font = .systemFont(ofSize: 13); message.textColor = .secondaryLabelColor
        stack.addArrangedSubview(message); message.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let line = NSBox(); line.boxType = .separator; stack.addArrangedSubview(line); line.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        engineLabel.font = .systemFont(ofSize: 13); stack.addArrangedSubview(engineLabel)
        dataLabel.font = .systemFont(ofSize: 12); dataLabel.textColor = .secondaryLabelColor
        stack.addArrangedSubview(dataLabel); dataLabel.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let tools = NSStackView(); tools.spacing = 10
        tools.addArrangedSubview(button("打开资料目录", #selector(openData))); tools.addArrangedSubview(button("查看运行日志", #selector(openLogs)))
        stack.addArrangedSubview(tools)
        let advanced = NSTextField(labelWithString: "连接帮助（通常无需填写）"); advanced.font = .systemFont(ofSize: 13, weight: .semibold); stack.addArrangedSubview(advanced)
        extensionField.placeholderString = "未自动识别时，粘贴侧栏设置中的扩展 ID"
        extensionField.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        stack.addArrangedSubview(extensionField); extensionField.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let advancedActions = NSStackView(); advancedActions.spacing = 10
        advancedActions.addArrangedSubview(button("选择旧项目迁入…", #selector(chooseProject)))
        uninstallButton = button("停用并卸载连接…", #selector(uninstall)); advancedActions.addArrangedSubview(uninstallButton)
        stack.addArrangedSubview(advancedActions)
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.8.0"
        let foot = NSTextField(wrappingLabelWithString: "关闭此窗口不影响后台任务。停用助手会保留稿件和模型配置。\n版本 \(appVersion) · 语音识别使用本机 MLX/BaoCut，AI 总结使用你配置的接口。")
        foot.font = .systemFont(ofSize: 11); foot.textColor = .tertiaryLabelColor
        stack.addArrangedSubview(foot); foot.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true)
        refresh()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil); return true
    }
    private func button(_ text: String, _ action: Selector) -> NSButton {
        let b = NSButton(title: text, target: self, action: action); b.bezelStyle = .rounded; return b
    }
    private func perform(_ args: [String], completion: (([String: Any]) -> Void)? = nil) {
        guard !busy else { return }; busy = true
        installButton.isEnabled = false; restartButton.isEnabled = false; uninstallButton.isEnabled = false
        let executable = engineURL
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process(); let pipe = Pipe()
            process.executableURL = executable; process.arguments = args
            process.standardOutput = pipe; process.standardError = FileHandle.nullDevice; process.standardInput = FileHandle.nullDevice
            var result: [String: Any]
            do {
                try process.run()
                let bytes = pipe.fileHandleForReading.readDataToEndOfFile(); process.waitUntilExit()
                result = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] ?? ["ok": false, "error": "助手组件没有返回有效状态，请重新安装应用。"]
            } catch { result = ["ok": false, "error": "无法启动助手组件，请重新安装应用。"] }
            let response = result
            DispatchQueue.main.async {
                self.busy = false; self.installButton.isEnabled = true
                if response["ok"] as? Bool != true {
                    let installed = self.latest["installed"] as? Bool == true
                    let running = self.latest["running"] as? Bool == true
                    let isBusy = self.latest["busy"] as? Bool == true
                    self.restartButton.isEnabled = running && !isBusy
                    self.uninstallButton.isEnabled = installed
                    self.message.stringValue = response["error"] as? String ?? "操作失败，请重试。"
                    self.message.textColor = .systemRed
                    self.titleLabel.stringValue = "需要处理连接问题"; self.titleLabel.textColor = .systemOrange
                } else { completion?(response) }
            }
        }
    }
    private func show(_ result: [String: Any]) {
        latest = result
        let installed = result["installed"] as? Bool == true, running = result["running"] as? Bool == true
        titleLabel.stringValue = running ? "● 本机服务已就绪" : installed ? "● 已安装，等待侧栏唤起" : "○ 尚未完成首次安装"
        titleLabel.textColor = running ? green : .labelColor
        detailLabel.stringValue = running ? "打开 Chrome 的“视频文字稿”侧栏即可使用。\n连接码由助手自动管理，不需要复制粘贴。" : installed ? "打开插件即可自动启动；也可以点击下方按钮立即连接。" : "点击“完成安装并连接”。助手会自动寻找 Chrome 扩展，并迁入旧资料库。"
        if result["busy"] as? Bool == true { detailLabel.stringValue += "\n当前有任务进行中，完成后才能重启服务。" }
        engineLabel.stringValue = result["transcriptionAvailable"] as? Bool == true ? "语音识别：已找到 BaoCut" : "语音识别：未找到 BaoCut，请安装到应用程序"
        if result["ffmpegAvailable"] as? Bool != true { engineLabel.stringValue += " · 缺少 ffmpeg（视频回退不可用）" }
        dataLabel.stringValue = "资料库：" + (result["dataPath"] as? String ?? "")
        restartButton.isEnabled = running && result["busy"] as? Bool != true
        uninstallButton.isEnabled = installed
        message.textColor = .secondaryLabelColor
        message.stringValue = result["message"] as? String ?? (running ? "可以关闭这个窗口。下次直接打开插件使用。" : "首次安装后，日常操作都在浏览器侧栏中完成。")
    }
    @objc private func refresh() { perform(["status"]) { self.show($0) } }
    @objc private func install() {
        let app = Bundle.main.bundleURL
        let userApplications = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
        if app.deletingLastPathComponent().path != "/Applications" && app.deletingLastPathComponent() != userApplications {
            let target = userApplications.appendingPathComponent("视频文字稿助手.app")
            do {
                try FileManager.default.createDirectory(at: userApplications, withIntermediateDirectories: true)
                if FileManager.default.fileExists(atPath: target.path) {
                    message.stringValue = "应用程序中已有助手，请打开该版本；更新时先退出助手，再用新版本替换。"
                    NSWorkspace.shared.activateFileViewerSelecting([target]); return
                }
                try FileManager.default.copyItem(at: app, to: target)
                NSWorkspace.shared.openApplication(at: target, configuration: NSWorkspace.OpenConfiguration()) { _, error in
                    DispatchQueue.main.async {
                        if error == nil { NSApp.terminate(nil) }
                        else { self.message.stringValue = "已复制到应用程序，请手动从“应用程序”打开助手。" }
                    }
                }
            } catch { message.stringValue = "未能复制到应用程序。请在 Finder 中将助手拖入“应用程序”后重新打开。" }
            return
        }
        var args = ["install", "--app", app.path]
        let eid = extensionField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if !eid.isEmpty { args += ["--extension-id", eid] }
        if let project = selectedProject { args += ["--migrate-from", project] }
        message.stringValue = "正在配置连接并检查旧资料库…"; message.textColor = .secondaryLabelColor
        perform(args) { _ in
            self.message.stringValue = "正在启动本机服务…"
            self.perform(["start"]) { self.show($0) }
        }
    }
    @objc private func restart() {
        message.stringValue = "正在检查任务并安全重启…"
        perform(["restart"]) { self.show($0) }
    }
    @objc private func openData() {
        if let path = latest["dataPath"] as? String {
            let url = URL(fileURLWithPath: path)
            if FileManager.default.fileExists(atPath: path) { NSWorkspace.shared.open(url) }
            else { message.stringValue = "资料库会在首次连接后创建。" }
        }
    }
    @objc private func openLogs() {
        if let path = latest["logPath"] as? String, FileManager.default.fileExists(atPath: path) {
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
        } else { message.stringValue = "服务尚未启动，没有运行日志。" }
    }
    @objc private func chooseProject() {
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.message = "选择原“视频文字稿”项目目录。迁移只复制文件，保留原资料库。"
        if panel.runModal() == .OK, let url = panel.url {
            selectedProject = url.path; message.stringValue = "已选择旧项目。点击“完成安装并连接”迁入；已有新资料库不会被覆盖。"
        }
    }
    @objc private func uninstall() {
        let alert = NSAlert(); alert.messageText = "停用本机助手？"
        alert.informativeText = "将停止空闲服务并移除 Chrome 自动连接。稿件和 API 配置会保留。有任务进行时不会停用。"
        alert.addButton(withTitle: "停用并保留资料"); alert.addButton(withTitle: "取消")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        perform(["uninstall"]) { self.show($0) }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = HelperApp(); app.delegate = delegate
app.run()

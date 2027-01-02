#if os(macOS)
import AppKit
import CNowUI
import NowUITexts

typealias Channel = NowUITexts.Channel
typealias ControlLifetime = NowUITexts.ControlLifetime
public typealias ChoiceValue = NowUITexts.ChoiceValue

private final class Editor: NSTextView {
    var lifetime: ControlLifetime?
}

/// 受信宿主在主线程管理窗口。首次挂载为空白编辑器。
@MainActor
public final class WindowHost: NSObject, NSWindowDelegate, NSTextViewDelegate {
    /// 仅标识受信宿主在本窗的当次绑定。撤销时使用原件，不能从安装信息推断任职。
    @MainActor final class Access {
        fileprivate weak var host: WindowHost?
        fileprivate init(_ host: WindowHost) { self.host = host }
    }

    private(set) var access: Access?
    private var withdrawing = false

    @MainActor public final class Decision {
        private(set) lazy var alert = NSAlert()
        fileprivate var presented = false
        fileprivate init() {}
    }

    let controller: NSWindowController
    private(set) weak var editor: NSTextView?
    private weak var input: InputRoot?
    private var composing: Bool {
        input?.form?.updating == true || (input?.editor ?? editor)?.hasMarkedText() == true
    }
    let menu = NSMenu()
    private weak var editorItem: NSMenuItem?
    let channel: Channel
    private var lifetime: ControlLifetime?
    private let readInstallation: @MainActor () -> TextInstallation?
    private var mounting = false
    private var controlMount: UInt64 = 0
    private let imageReaders = NSHashTable<ImageReader>.weakObjects()
    private var drawingImage: ImageReader?
    private var state: StatePage?
    private var launchProbe: LaunchProbe?
    private weak var launchWindow: NSWindow?
    var firstFrame: FirstFrame? { mounting || closed ? nil : state?.firstFrame }
    private var cancelled = false
    public private(set) var dirty = false
    public private(set) var closed = false
    public private(set) var decision: Decision?

    /// 由本窗口的语言环境决定。换向时原图标立即失效，即使随后切回原方向。
    public var layoutDirection = NSApplication.shared.userInterfaceLayoutDirection {
        didSet {
            if oldValue != layoutDirection {
                (controller.window?.contentView as? ImageRoot)?.directionChanged()
            }
        }
    }

    public init(windowID: UInt64, generation: UInt64, frame: NSRect,
                slots: UInt32, bytes: UInt32,
                installation: @escaping @MainActor () -> TextInstallation? = { nil }) throws {
        self.readInstallation = installation
        let target = NowuiTarget(window: windowID, generation: generation)
        channel = try Channel(target: target, slots: slots, bytes: bytes)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable],
                              backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.isExcludedFromWindowsMenu = true
        controller = NSWindowController(window: window)
        super.init()
        access = Access(self)
        let view = Editor(frame: NSRect(origin: .zero, size: frame.size))
        lifetime = ControlLifetime(channel)
        view.lifetime = lifetime
        view.delegate = self
        editor = view
        window.contentView = view
        window.delegate = self
        menu.autoenablesItems = false
        installEditorMenu()
        _ = focus()
    }

    private func installEditorMenu() {
        removeEditorMenu()
        guard access != nil else { return }
        let item = NSMenuItem(title: "全选", action: #selector(selectEditor), keyEquivalent: "")
        item.target = self
        editorItem = item
        menu.addItem(item)
    }

    private func removeEditorMenu() {
        let item = editorItem
        editorItem = nil
        item?.isEnabled = false
        item?.target = nil
        item?.action = nil
        item?.keyEquivalent = ""
        menu.removeAllItems()
    }

    private func installation() -> TextInstallation? {
        guard let original = access else { return nil }
        let value = readInstallation()
        return access === original ? value : nil
    }

    /// 同窗换任职只传该窗。共同退出时由受信宿主给出全部受影响的原件。
    static func revoke(_ originals: [Access]) {
        var affected: [WindowHost] = []
        for original in originals {
            guard let host = original.host, host.access === original else { continue }
            host.access = nil
            host.withdrawing = true
            affected.append(host)
        }
        // AppKit 撤焦和隐藏都可能重入其他窗口。先失效整批，再撤下各窗。
        for host in affected { host.withdrawAccess() }
        for host in affected { host.withdrawing = false }
    }

    /// 只在外部已重新核准后调用。新展示须重新挂载，不恢复原控件和等待。
    @discardableResult
    func renewAccess() throws -> Access {
        guard access == nil, !withdrawing, !closed, !mounting, !dirty, controller.window != nil
        else { throw TextFailure.unavailable }
        let next = Access(self)
        access = next
        return next
    }

    private func withdrawAccess() {
        guard !closed, let window = controller.window else { return }
        let root = window.contentView
        root?.isHidden = true
        (root as? RouteResultRoot)?.stop()
        (root as? InputRoot)?.stop()
        input = nil
        endState()
        for reader in imageReaders.allObjects { reader.cancel() }
        cancelDecision()
        removeEditorMenu()
        window.makeFirstResponder(nil)
        editor?.delegate = nil
        editor?.breakUndoCoalescing()
        editor?.string = ""
        editor = nil
        window.contentView = nil
    }

    /// 仅在初次安装前由受信宿主选定。失败或结束后不得把同窗再用作另一轮启动。
    func observeLaunch(_ expected: LaunchBinding, record: consuming LaunchRecord,
                       authority: @escaping LaunchProbe.Authority) throws {
        guard !closed, !mounting, !cancelled, !dirty, state == nil, launchProbe == nil,
              expected.namespace.count == 32, expected.serial != 0, expected.display != 0,
              expected.window == channel.target.window, expected.windowGeneration == channel.target.generation,
              let window = controller.window, let editor, editor.window === window,
              window.contentView === editor else { throw TextFailure.unavailable }
        launchProbe = try LaunchProbe(expected, record: record, authority: authority)
        launchWindow = window
    }

    /// 只解除本次状态页的探测限制，不改变业务权限。
    func finishLaunch(_ proof: consuming LaunchProbe.Confirmation) throws {
        guard !closed, !mounting, !cancelled, let state else { throw TextFailure.unavailable }
        try state.finishLaunch(proof)
        // 只有原页确已开放，后续展示才按各自的安装资格重新挂载。
        guard !closed, !cancelled, self.state === state else { throw TextFailure.unavailable }
        launchProbe = nil
    }

    /// 由应用显式展示本窗，构造和挂载页面不会改变桌面焦点。
    public func show() {
        guard !closed else { return }
        controller.showWindow(nil)
    }

    /// 只接受原生准入核过的单页静态正文。未提交的编辑阻止换页。
    public func mountTexts(manifest: [UInt8], page: [UInt8]) throws {
        _ = try mountStatic { approved, current, lifetime in
            try StaticRoot.read(manifest, page, approved, current, lifetime)
        }
    }

    /// 撤权或结束展示时由原宿主同步调用返回的停止动作。
    public func mountInput(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        try mountEditor(manifest, page, formDisplay: nil)
    }

    // 仅供受信宿主交入同窗决定。独立于未保存编辑的关闭提示，不注册系统激活。
    func mountDialog(manifest: [UInt8], page: [UInt8], display: UInt64) throws -> DialogRoot {
        try mountStatic { approved, current, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window
            else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try channel.dialogIndex(manifest, page, approved, display: display,
                                                mount: controlMount, current: current)
            return try DialogRoot(index, page, lifetime) { [weak self, weak window] in
                guard let self, let window, !closed, installation() == approved,
                      !closed, controller.window === window else { return nil }
                return !mounting && decision == nil
            }
        }
    }

    // 仅供受信宿主核对同窗选择和回填。没有注册系统激活或打开面板。
    func mountPicker(manifest: [UInt8], page: [UInt8], display: UInt64) throws -> PickerRoot {
        try mountStatic { approved, current, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window
            else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try channel.pickerIndex(manifest, page, approved, display: display,
                                                mount: controlMount, current: current)
            return try PickerRoot(index, page, lifetime) { [weak self, weak window] in
                guard let self, let window, !closed, installation() == approved,
                      !closed, controller.window === window else { return nil }
                return !mounting && decision == nil
            }
        }
    }

    // 内部核验编辑和关闭保护。没有独立激活依据，不对应用开放表单挂载。
    func mountFormEditor(manifest: [UInt8], page: [UInt8], display: UInt64) throws -> @MainActor () -> Void {
        try mountEditor(manifest, page, formDisplay: display)
    }

    // 仅内部对照草稿与提交的交接。尚未接入系统独立激活，不对应用开放。
    func mountSwitchForm(manifest: [UInt8], page: [UInt8], display: UInt64) throws -> @MainActor () -> Void {
        let root: SwitchFormRoot = try mountStatic { approved, _, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window
            else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try lifetime.channel.switchFormIndex(manifest, page, approved,
                                                            display: display, mount: controlMount)
            return try SwitchFormRoot(index, page, lifetime, edited: { [weak self] in self?.markEdited() }) {
                [weak self, weak window] in
                guard let self, let window, !closed, !mounting, installation() == approved,
                      !closed, controller.window === window else { return nil }
                return self
            }
        }
        return { [weak root] in root?.stop() }
    }

    private func mountEditor(_ manifest: [UInt8], _ page: [UInt8],
                             formDisplay: UInt64?) throws -> @MainActor () -> Void {
        let root: InputRoot = try mountStatic { approved, _, lifetime in
            let authorized = { @MainActor [weak self, weak window = controller.window] in
                guard let self, let window, !closed, installation() == approved else { return false }
                return !closed && controller.window === window
            }
            let edited: @MainActor () -> Void = { [weak self] in self?.markEdited() }
            guard let display = formDisplay else {
                return try InputRoot.read(manifest, page, approved, lifetime, authorized: authorized, edited: edited)
            }
            guard display != 0, controlMount < .max else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try lifetime.channel.textFormIndex(manifest, page, approved, display: display, mount: controlMount)
            return try InputRoot.formEditor(index, page, lifetime, authorized: authorized, edited: edited)
        }
        input = root
        root.onStop = { [weak self, weak root] in
            guard let self, let root, input === root else { return }
            input = nil
            removeEditorMenu()
        }
        return { [weak root] in root?.stop() }
    }

    /// 仅供原展示期的受信宿主。回填不派发用户操作，换绑或撤权时立即停用本次挂载。
    public func mountSwitch(manifest: [UInt8], page: [UInt8], display: UInt64,
                            report: @escaping @MainActor (Error) -> Void) throws
        -> (publish: @MainActor (Bool) throws -> Void, stop: @MainActor () -> Void) {
        let root: SwitchRoot = try mountStatic { approved, _, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window else {
                throw TextFailure.unavailable
            }
            controlMount += 1
            return try SwitchRoot(manifest, page, approved, lifetime, display: display, mount: controlMount,
                                  report: report) { [weak self, weak window] in
                guard let self, let window, !closed, installation() == approved else { return false }
                return !closed && controller.window === window
            }
        }
        return ({ [weak root] checked in
            guard let root else { throw TextFailure.unavailable }
            try root.publish(checked)
        }, { [weak root] in root?.stop() })
    }

    /// 整组按原键回填，不触发用户动作。结束展示或撤权时同步停用本次挂载。
    public func mountChoice(manifest: [UInt8], page: [UInt8], display: UInt64,
                            report: @escaping @MainActor (Error) -> Void) throws
        -> (publish: @MainActor (ChoiceValue) throws -> Void, stop: @MainActor () -> Void) {
        let root: ChoiceRoot = try mountStatic { approved, _, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window else {
                throw TextFailure.unavailable
            }
            controlMount += 1
            let binding = try ChoiceBinding(manifest, page, approved, lifetime.channel,
                                            display: display, mount: controlMount)
            return ChoiceRoot(binding, lifetime, report: report) { [weak self, weak window] first in
                guard let self, let window, !closed, installation() == approved else { return false }
                return !closed && (first || !mounting) && controller.window === window
            }
        }
        return ({ [weak root] value in
            guard let root else { throw TextFailure.unavailable }
            try root.binding.publish(value)
        }, { [weak root] in root?.binding.stop() })
    }

    /// 只读列表。宿主在资格失效时同步调用返回的停止动作，只撤下这次挂载。
    public func mountList(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        let root = try mountStatic { approved, _, lifetime in
            try ListRoot.read(manifest, page, approved, lifetime)
        }
        return { [weak root] in root?.stop() }
    }

    /// 只读固定表格。安装或显示资格失效时，只停止本次挂载。
    public func mountTable(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        let root = try mountStatic { approved, _, lifetime in
            try ListRoot.readTable(manifest, page, approved, lifetime)
        }
        return { [weak root] in root?.stop() }
    }

    /// 只读固定树。展开与选中只属于本次挂载。
    public func mountTree(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        let root = try mountStatic { approved, _, lifetime in
            try TreeRoot.read(manifest, page, approved, lifetime)
        }
        return { [weak root] in root?.stop() }
    }

    /// 每窗按实际像素预留位图与绘制暂存。reserve 返回本次预留的唯一归还动作。
    /// 安装或环境失效时，宿主须同步撤销 current 并调用本次挂载返回的停止动作。
    public func mountImage(manifest: [UInt8], page: [UInt8],
                           current: @escaping @MainActor () -> ImageInstallation?,
                           reserve: @MainActor (Int) -> (@MainActor () -> Void)?) throws -> @MainActor () -> Void {
        let root: ImageRoot = try mountStatic { approved, original, lifetime in
            guard let image = current(), original() == approved else { throw TextFailure.unavailable }
            try image.check(current: approved, manifest: manifest, page: page)
            let valid: @MainActor () -> Bool = { [weak self] in
                guard let self, !self.closed, self.installation() == approved,
                      current() === image, self.installation() == approved, !self.closed else { return false }
                guard let colors = image.monochrome else { return true }
                return colors.currentContrast && colors.direction == self.layoutDirection
                    && colors.appearance == self.controller.window?.effectiveAppearance.name
            }
            // Rust 已经核过两项之和不超过本次 Int 范围内的峰值额度。
            let bytes = (image.rowBytes + 4 * image.pixelWidth) * image.pixelHeight
            guard valid(), let window = controller.window,
                  window.convertToBacking(NSRect(x: 0, y: 0, width: image.width, height: image.height)).size
                    == NSSize(width: image.pixelWidth, height: image.pixelHeight),
                  let release = reserve(bytes) else { throw TextFailure.unavailable }
            return try ImageRoot(host: self, approval: image, lifetime: lifetime, current: valid, release: release)
        }
        return { [weak root] in root?.stop() }
    }

    private func navigationOwner(_ window: NSWindow, _ approved: TextInstallation) -> @MainActor () -> Bool? {
        { [weak self, weak window] in
            guard let self, let window, !closed, installation() == approved,
                  !closed, controller.window === window else { return nil }
            return !mounting && decision == nil
        }
    }

    // 仅供受信宿主核对原窗、目标挂载和返回。没有注册系统激活。
    func mountNavigation(manifest: [UInt8], entry: [UInt8], detail: [UInt8],
                         display: UInt64) throws -> NavigationRoot {
        try mountStatic { approved, _, lifetime in
            guard display != 0, controlMount < .max, let window = controller.window
            else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try channel.navigationIndex(manifest, entry, detail, approved)
            return try NavigationRoot(index, entry, detail, lifetime, display: display, mount: controlMount,
                                      available: window.contentLayoutRect.size, owner: navigationOwner(window, approved))
        }
    }

    func mountRouteResult(manifest: [UInt8], entry: [UInt8], detail: [UInt8],
                          source: UInt64, display: UInt64, revision: UInt64) throws -> RouteResultRoot {
        try mountStatic { approved, _, lifetime in
            guard source != 0, display != 0, revision != 0, controlMount < .max, let window = controller.window
            else { throw TextFailure.unavailable }
            controlMount += 1
            let index = try channel.routeResultIndex(manifest, entry, detail, approved)
            return try RouteResultRoot(index, entry, detail, lifetime, source: source, display: display,
                                       mount: controlMount, revision: revision, owner: navigationOwner(window, approved))
        }
    }

    private func mountStatic<Root: NSView>(
        _ make: (TextInstallation, @MainActor () -> TextInstallation?, ControlLifetime) throws -> Root
    ) throws -> Root {
        guard let originalAccess = access, launchProbe == nil, !mounting, !closed, !dirty, state == nil, let lifetime,
              let window = controller.window, !composing else { throw TextFailure.unavailable }
        mounting = true
        defer { mounting = false }
        let original = window.contentView
        func current(_ expected: NSView?) -> TextInstallation? {
            let record = installation()
            guard access === originalAccess, !closed, !dirty, controller.window === window, window.contentView === expected,
                  !composing else { return nil }
            return record
        }
        guard let approved = current(original) else { throw TextFailure.unavailable }
        let root = try make(approved, { current(original) }, lifetime)
        guard current(original) == approved else { throw TextFailure.unavailable }
        // 换根和切换可见性都可能同步触发宿主回调。先隐藏，复核通过才展示。
        func ready() -> Bool {
            current(root) == approved && (root as? ImageRoot)?.ready != false
                && (root as? ListRoot)?.active != false
                && (root as? TreeRoot)?.active != false
                && (root as? NavigationRoot)?.active != false
                && (root as? RouteResultRoot)?.active != false
                && (root as? PickerRoot)?.active != false
                && (root as? DialogRoot)?.active != false
                && (root as? InputRoot)?.active != false
                && (root as? SwitchFormRoot)?.active != false
                && !closed && window.contentView === root && root.window === window
        }
        func withdraw() -> TextFailure {
            (root as? InputRoot)?.stop()
            (root as? SwitchFormRoot)?.stop()
            (root as? ListRoot)?.stop()
            (root as? TreeRoot)?.stop()
            (root as? NavigationRoot)?.stop()
            (root as? RouteResultRoot)?.stop()
            (root as? PickerRoot)?.stop()
            (root as? DialogRoot)?.stop()
            (root as? ImageRoot)?.stop()
            (root as? SwitchRoot)?.stop()
            (root as? ChoiceRoot)?.binding.stop()
            if !closed, window.contentView === root {
                // 安装资格已经不明，不能重新展示此前安装的页面。
                window.contentView = original === editor ? original : nil
                if !closed, let editor, window.contentView === editor { installEditorMenu() }
                else { removeEditorMenu() }
            }
            return .unavailable
        }
        root.isHidden = true
        window.contentView = root
        if root is InputRoot { installEditorMenu() }
        else { removeEditorMenu() }
        guard ready() else { throw withdraw() }
        root.isHidden = false
        guard ready(), !root.isHidden else { throw withdraw() }
        do {
            try (root as? NavigationRoot)?.start()
            try (root as? RouteResultRoot)?.start()
            try (root as? SwitchFormRoot)?.start()
            try (root as? SwitchRoot)?.start()
            try (root as? ChoiceRoot)?.start()
        } catch { _ = withdraw(); throw error }
        guard access === originalAccess, !closed, window.contentView === root else { throw withdraw() }
        editor?.delegate = nil
        editor = nil
        return root
    }

    /// 每个展示期重新挂载。宿主核准当前展示与测量环境，失效时立即调用 endState。
    public func mountState(manifest: [UInt8], page: [UInt8], display: UInt64, gap: CGFloat,
                           environment: @escaping @MainActor () -> UInt64?,
                           report: @escaping @MainActor (Error) -> Void) throws {
        guard access != nil, !mounting, !closed, !dirty, state == nil, let lifetime, let window = controller.window,
              !composing else { throw TextFailure.unavailable }
        mounting = true
        defer {
            mounting = false
            if state == nil { launchProbe?.cancel() }
        }
        if launchProbe != nil {
            let original = launchWindow
            launchWindow = nil
            guard original === window, let editor, window.contentView === editor,
                  editor.window === window else { throw TextFailure.unavailable }
        }
        cancelled = false
        guard let approved = installation(), !cancelled, !closed else { throw TextFailure.unavailable }
        if let launchBinding = launchProbe?.binding {
            guard launchBinding.installation == approved, launchBinding.display == display else {
                throw TextFailure.unavailable
            }
        }
        let candidate = try StatePage(window: window, lifetime: lifetime, display: display, gap: gap,
            manifest: manifest, page: page, approval: approved, report: report) { [weak self, weak window] in
            guard let self, !closed, let window, let revision = environment(), installation() == approved, !cancelled,
                  !closed, !dirty, controller.window === window,
                  !composing else { return nil }
            return revision
        }
        if launchProbe != nil, window.contentView !== editor { throw TextFailure.unavailable }
        state = candidate
        do {
            try candidate.render(observe: launchProbe)
            guard !closed, state === candidate else { throw TextFailure.unavailable }
        } catch {
            candidate.close()
            state = nil
            throw error
        }
        editor?.delegate = nil
        editor = nil
        removeEditorMenu()
    }

    /// 同一展示期内变更宽度、字体或测量环境时，以新挂载恢复已确认值。
    public func refreshState() throws {
        guard !closed, !mounting, let state, !state.rendering else { throw TextFailure.unavailable }
        do { try state.render() }
        catch {
            state.root?.suspend()
            throw error
        }
    }

    public func windowDidResize(_ notification: Notification) {
        guard let state, !mounting, !state.rendering, let window = controller.window,
              notification.object as? NSWindow === window else { return }
        do { try refreshState() }
        catch { if self.state === state { state.report(error) } }
    }

    public func endState() {
        cancelled = true
        launchProbe?.cancel()
        launchWindow = nil
        let previous = state
        state = nil
        previous?.close()
    }

    // 隐藏父窗的 attachedSheet 可能为空，仍须核对本窗已呈现的提示。
    private var editorWindow: NSWindow? {
        guard let access, let window = controller.window else { return nil }
        func available() -> Bool {
            self.access === access && controller.window === window && !mounting && !closed &&
                decision?.presented != true && window.attachedSheet == nil
        }
        guard available() else { return nil }
        if let input {
            guard input.current(), self.input === input, input.window === window, available() else { return nil }
        } else if editor?.window !== window { return nil }
        return window
    }

    @discardableResult
    public func focus() -> Bool {
        guard let window = controller.window else { return false }
        // 安装核验可能同步转焦。只在原窗仍由原响应者接收输入时继续。
        let responder = window.firstResponder
        guard editorWindow === window, window.firstResponder === responder else { return false }
        if let input {
            return window.makeFirstResponder(input.field) && editorWindow === window &&
                self.input === input && input.editor != nil && window.firstResponder === input.editor
        }
        guard let editor else { return false }
        return window.makeFirstResponder(editor) && editorWindow === window
            && self.editor === editor && window.firstResponder === editor
    }

    @objc private func selectEditor(_ item: NSMenuItem) {
        guard item === editorItem, item.menu === menu, let window = editorWindow,
              item === editorItem, item.menu === menu, let editor = input?.editor ?? editor,
              window.firstResponder === editor, !composing else { return }
        editor.selectAll(item)
    }

    public func textDidChange(_ notification: Notification) {
        guard !closed, let editor, notification.object as? NSTextView === editor else { return }
        markEdited()
    }

    private func markEdited() {
        dirty = true
        cancelDecision()
    }

    public func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !closed, sender === controller.window, !composing,
              sender.attachedSheet == nil else { return false }
        guard dirty else { return true }
        let request = decision ?? Decision()
        decision = request
        if sender.isVisible { present(request) }
        return false
    }

    func present(_ request: Decision) {
        guard !closed, decision === request, !request.presented,
              let window = controller.window, window.attachedSheet == nil else { return }
        request.presented = true
        let alert = request.alert
        alert.messageText = String(localized: "要放弃未保存的更改吗？")
        let keep = alert.addButton(withTitle: String(localized: "继续编辑"))
        keep.keyEquivalent = "\r"
        let discard = alert.addButton(withTitle: String(localized: "放弃更改"))
        discard.hasDestructiveAction = true
        alert.beginSheetModal(for: window) { [weak self, weak request, weak window] response in
            guard let self, let request, let window, self.controller.window === window,
                  self.decision === request else { return }
            request.presented = false
            self.resolve(request, discard: response == .alertSecondButtonReturn)
        }
    }

    private func cancelDecision() {
        guard let request = decision else { return }
        decision = nil
        if request.presented, let window = controller.window, request.alert.window.sheetParent === window {
            window.endSheet(request.alert.window, returnCode: .cancel)
        }
    }

    /// 可见窗口由本窗的系统提示确认。隐藏窗口的未保存更改保留到显式决定。
    public func requestClose() {
        guard !closed, let window = controller.window, windowShouldClose(window) else { return }
        window.close()
    }

    @discardableResult
    public func resolve(_ request: Decision, discard: Bool) -> Bool {
        guard !closed, decision === request, !request.presented, dirty,
              let window = controller.window else { return false }
        decision = nil
        if discard {
            guard !composing else { return false }
            dirty = false
            window.close()
        } else {
            (window.contentView as? SwitchFormRoot)?.resumeEditing()
        }
        return true
    }

    public func windowWillClose(_ notification: Notification) {
        guard !closed, let window = controller.window, notification.object as? NSWindow === window else { return }
        closed = true
        access = nil
        (window.contentView as? RouteResultRoot)?.stop()
        input?.stop()
        (window.contentView as? PickerRoot)?.stop()
        (window.contentView as? DialogRoot)?.stop()
        (window.contentView as? SwitchFormRoot)?.stop()
        (window.contentView as? SwitchRoot)?.stop()
        (window.contentView as? ChoiceRoot)?.binding.stop()
        for reader in imageReaders.allObjects { reader.cancel() }
        cancelDecision()
        endState()
        channel.stop()
        removeEditorMenu()
        window.makeFirstResponder(nil)
        editor?.breakUndoCoalescing()
        editor?.delegate = nil
        window.contentView = nil
        window.delegate = nil
        controller.window = nil
        lifetime = nil
    }
}

extension WindowHost {
    /// 由已核原件指定语义。普通图像不能请求镜像或着色。
    enum ImageUse {
        case image
        case icon(directional: Bool)
        case monochromeIcon(directional: Bool, colors: ImageInstallation.MonochromeBoundary)
    }

    /// 在请求借用时绑定原窗、原挂载及量化后的目标。此记录本身不授予资源使用权。
    @MainActor
    struct ImageTarget {
        fileprivate weak var host: WindowHost?
        fileprivate weak var window: NSWindow?
        fileprivate weak var root, view: NSView?
        fileprivate let use: ImageUse
        fileprivate let rect, pixels: NSRect
        fileprivate let direction: NSUserInterfaceLayoutDirection
        fileprivate let appearance: NSAppearance.Name
        fileprivate let environment: UInt64

        init?(_ host: WindowHost, view: NSView, rect: NSRect, use: ImageUse, environment: UInt64) {
            guard environment != 0, !host.closed, let window = host.controller.window,
                  let root = window.contentView, view.window === window,
                  view === root || view.isDescendant(of: root),
                  rect.size.width > 0, rect.size.height > 0, view.bounds.contains(rect) else { return nil }
            let pixels = view.convertToBacking(rect)
            guard !pixels.isEmpty, pixels == pixels.integral else { return nil }
            if case let .monochromeIcon(_, colors) = use {
                guard colors.appearance == view.effectiveAppearance.name,
                      colors.direction == view.userInterfaceLayoutDirection else { return nil }
            }
            self.host = host
            self.window = window
            self.root = root
            self.view = view
            self.use = use
            self.rect = rect
            self.pixels = pixels
            direction = view.userInterfaceLayoutDirection
            appearance = view.effectiveAppearance.name
            self.environment = environment
        }
    }

    /// 仅由受信宿主为一个已核的实际读者构造。每次借用使用独立对象，
    /// 任何换图、改用途或换挂载都必须换对象，已失效的对象不得再次登记。
    @MainActor
    final class ImageReader {
        enum Slot { case source, fallback }
        enum Purpose { case image, monochromeIcon }

        // 许可登记可由 current 闭包的来源持有，不能反向保活读者。
        struct Current {
            weak var reader: ImageReader?
            let permission: UInt64
            let environment: UInt64
        }

        let member: String
        let slot: Slot
        let purpose: Purpose
        let permission: UInt64
        fileprivate let target: ImageTarget
        private var image: CGImage?
        private var current: (@MainActor () -> Current?)?
        private var release: (@MainActor () -> Void)?
        private var inUse = false

        /// 在借出时创建。归还闭包只绑定原借出凭据，不捕获读者或按当前槽位归还。
        init(image: CGImage, target: ImageTarget, member: String, slot: Slot,
             purpose: Purpose, permission: UInt64,
             current: @escaping @MainActor () -> Current?,
             release: @escaping @MainActor () -> Void) {
            self.image = image
            self.target = target
            self.member = member
            self.slot = slot
            self.purpose = purpose
            self.permission = permission
            self.current = current
            self.release = release
            guard let host = target.host, !host.closed else {
                cancel()
                return
            }
            host.imageReaders.add(self)
        }

        private var matchesTarget: Bool {
            switch target.use {
            case .image, .icon: purpose == .image
            case .monochromeIcon: purpose == .monochromeIcon && slot == .source
            }
        }

        fileprivate func begin() throws -> CGImage {
            guard !inUse, let image, current != nil, !member.allSatisfy(\.isWhitespace),
                  matchesTarget, permission != 0 else {
                cancel()
                throw TextFailure.invalid
            }
            inUse = true
            return image
        }

        fileprivate var active: Bool { inUse && current != nil }

        fileprivate func valid() -> Bool {
            guard let live = current?() else { return false }
            return active && live.reader === self && live.permission == permission
                && live.environment == target.environment
        }

        // 复核中取消只能撤销交付，仍在使用的位图在退出绘制后归还。
        func cancel() {
            current = nil
            if !inUse { finish() }
        }

        fileprivate func finish() {
            guard let giveBack = release else { return }
            release = nil
            target.host?.imageReaders.remove(self)
            current = nil
            image = nil
            inUse = false
            giveBack()
        }

        isolated deinit { release?() }
    }

    /// 只在原视图的 draw 中同步使用。临时 RGBA8 区由调用方预留。
    func drawBorrowed(_ reader: ImageReader, scratchBytes: Int) throws {
        if let active = drawingImage {
            active.cancel()
            reader.cancel()
            throw TextFailure.invalid
        }
        let image = try reader.begin()
        let target = reader.target
        drawingImage = reader
        defer {
            reader.finish()
            drawingImage = nil
        }
        guard target.host === self, let window = target.window,
              let view = target.view, let root = target.root, NSView.focusView === view,
              let destination = NSGraphicsContext.current?.cgContext,
              !image.isMask, image.width > 0, image.height > 0,
              target.pixels.size == NSSize(width: image.width, height: image.height),
              image.width <= scratchBytes / 4 / image.height,
              let space = image.colorSpace, space.model == .rgb, image.bitsPerComponent == 8 else {
            throw TextFailure.invalid
        }
        let transform = destination.ctm
        let rect = target.rect
        let device = destination.convertToDeviceSpace(rect)
        guard device == device.integral, device.size == target.pixels.size, transform.a > 0,
              transform.b == 0, transform.c == 0 else { throw TextFailure.invalid }
        func verify() throws {
            guard reader.valid(), !closed, controller.window === window,
                  window.contentView === root, view.window === window, NSView.focusView === view,
                  view === root || view.isDescendant(of: root),
                  !view.isHiddenOrHasHiddenAncestor, view.bounds.contains(rect),
                  view.userInterfaceLayoutDirection == target.direction,
                  view.effectiveAppearance.name == target.appearance,
                  view.convertToBacking(rect) == target.pixels,
                  NSGraphicsContext.current?.cgContext === destination, destination.ctm == transform,
                  destination.boundingBoxOfClipPath.intersects(rect),
                  (transform.d < 0) == view.isFlipped, reader.active else {
                throw TextFailure.unavailable
            }
        }
        try verify()
        guard let buffer = CGContext(data: nil, width: image.width, height: image.height,
            bitsPerComponent: 8, bytesPerRow: 4 * image.width, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw TextFailure.unavailable }
        let area = NSRect(origin: .zero, size: target.pixels.size)
        buffer.clear(area)
        switch target.use {
        case .image: break
        case .icon(let directional), .monochromeIcon(let directional, _):
            if directional && target.direction == .rightToLeft {
                buffer.translateBy(x: area.width, y: 0)
                buffer.scaleBy(x: -1, y: 1)
            }
        }
        if case let .monochromeIcon(_, colors) = target.use {
            guard [.first, .last, .premultipliedFirst, .premultipliedLast].contains(image.alphaInfo),
                  space.name == CGColorSpace.sRGB else { throw TextFailure.invalid }
            // 承载面和掩码同批绘制，末次复核前不碰窗口。
            buffer.setFillColor(colors.surface)
            buffer.fill(area)
            buffer.clip(to: area, mask: image)
            buffer.setFillColor(colors.foreground)
            buffer.fill(area)
        } else {
            buffer.draw(image, in: area)
        }
        guard let result = buffer.makeImage() else { throw TextFailure.unavailable }
        try verify()
        destination.saveGState()
        defer { destination.restoreGState() }
        if view.isFlipped {
            destination.translateBy(x: 0, y: rect.minY + rect.maxY)
            destination.scaleBy(x: 1, y: -1)
        }
        destination.setBlendMode(.normal)
        destination.setAlpha(1)
        destination.draw(result, in: rect)
    }
}
#endif

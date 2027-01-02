#if os(iOS)
import UIKit
import PhotosUI
import CNowUI
import NowUITexts

public typealias TextInstallation = NowUITexts.TextInstallation
public typealias ChoiceValue = NowUITexts.ChoiceValue
public typealias UTCInstant = NowUITexts.UTCInstant

@MainActor
private protocol SceneControl: AnyObject {
    associatedtype Value
    var applying: Bool { get }
    var stopped: Bool { get }
    func start(_ current: @escaping @MainActor () -> Bool,
               visible: @escaping @MainActor (Bool) -> Bool) throws
    func publish(_ value: Value) throws
    func stop()
}

extension SwitchRoot: SceneControl {}
extension ChoiceRoot: SceneControl {}

/// 由所属 Scene 持有，每个根窗口一个。断开时调用 disconnect，重连须新建宿主。
@MainActor
public final class SceneHost: NSObject, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private weak var scene: UIWindowScene?
    private weak var window: UIWindow?
    private weak var root: UIViewController?
    private let installation: @MainActor () -> TextInstallation?
    private let photoOrigin: @MainActor (UIControl) -> PhotoOrigin?
    private var generation = NSObject()
    private var busy = false
    private var content: UIScrollView?
    private weak var input: InputRoot?
    private weak var control: (any SceneControl)?
    private var controlLifetime: ControlLifetime?
    private var controlMount: UInt64 = 0

    public init?(window: UIWindow, root: UIViewController,
                 installation: @escaping @MainActor () -> TextInstallation?,
                 photoOrigin: @escaping @MainActor (UIControl) -> PhotoOrigin? = { _ in nil }) {
        guard let scene = window.windowScene, window.rootViewController === root else { return nil }
        self.scene = scene
        self.window = window
        self.root = root
        self.installation = installation
        self.photoOrigin = photoOrigin
        super.init()
    }

    private func owns(_ stamp: NSObject, _ controller: UIViewController) -> Bool {
        guard let scene, let window else { return false }
        return stamp === generation && controller === root && window.windowScene === scene &&
            window.rootViewController === controller && controller.viewIfLoaded?.window === window &&
            !controller.isBeingDismissed
    }

    private var visible: Bool {
        scene?.activationState == .foregroundActive && window?.isHidden == false &&
            root?.presentedViewController == nil
    }

    private func active(_ stamp: NSObject, _ controller: UIViewController) -> Bool {
        owns(stamp, controller) && visible
    }

    public func mountTexts(manifest: [UInt8], page: [UInt8]) throws {
        _ = try mount { approved, current in
            let labels = try TextReader.read(manifest, page, approved, current)
            let stack = UIStackView()
            for item in labels {
                let label = UILabel()
                label.text = item.value
                label.numberOfLines = 0
                label.accessibilityIdentifier = String(item.reference)
                stack.addArrangedSubview(label)
            }
            return stack
        }
    }

    /// 已有输入或正在编辑时不换页。明确结束展示或撤权时同步调用本次停止动作。
    public func mountInput(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        let editor = try mount { approved, _ in
            InputRoot.make(try SceneInput(manifest, page, approved))
        }
        return { [weak self, weak editor] in
            guard let self, let editor, input === editor else { return }
            unmount()
        }
    }

    /// 第一次成功挂载时固定原窗身份。换展示或撤权时，立即调用本次的停止动作。
    public func mountSwitch(manifest: [UInt8], page: [UInt8], windowID: UInt64,
                            windowGeneration: UInt64, display: UInt64,
                            report: @escaping @MainActor (Error) -> Void) throws
        -> (publish: @MainActor (Bool) throws -> Void, stop: @MainActor () -> Void) {
        try mountControl(windowID, windowGeneration, display) { approved, owner, mount -> SwitchRoot in
            let binding = try SwitchBinding(manifest, page, approved, owner.channel, display: display, mount: mount)
            return SwitchRoot.make(binding, owner, report)
        }
    }

    /// 与开关共用原窗身份、通道及挂载序号。父级仅按选中顺序回填完整值。
    public func mountChoice(manifest: [UInt8], page: [UInt8], windowID: UInt64,
                            windowGeneration: UInt64, display: UInt64,
                            report: @escaping @MainActor (Error) -> Void) throws
        -> (publish: @MainActor (ChoiceValue) throws -> Void, stop: @MainActor () -> Void) {
        try mountControl(windowID, windowGeneration, display) { approved, owner, mount -> ChoiceRoot in
            let binding = try ChoiceBinding(manifest, page, approved, owner.channel, display: display, mount: mount)
            return ChoiceRoot(binding, owner, report)
        }
    }

    private func mountControl<Body: UIView & SceneControl>(
        _ windowID: UInt64, _ windowGeneration: UInt64, _ display: UInt64,
        _ make: (TextInstallation, ControlLifetime, UInt64) throws -> Body
    ) throws -> (publish: @MainActor (Body.Value) throws -> Void, stop: @MainActor () -> Void) {
        var candidate: ControlLifetime?
        defer { candidate?.channel.stop() }
        let mounted: Body = try mount { approved, _ in
            guard display != 0, controlMount < .max else { throw TextFailure.unavailable }
            let owner: ControlLifetime
            if let controlLifetime {
                let target = controlLifetime.channel.target
                guard target.window == windowID, target.generation == windowGeneration
                else { throw TextFailure.unavailable }
                owner = controlLifetime
            } else {
                let target = NowuiTarget(window: windowID, generation: windowGeneration)
                owner = ControlLifetime(try Channel(target: target, slots: 1, bytes: 1))
                candidate = owner
            }
            controlMount += 1
            return try make(approved, owner, controlMount)
        }
        if let owner = candidate {
            controlLifetime = owner
            candidate = nil
        }
        return ({ [weak self, weak mounted] value in
            guard let self, let mounted, control === mounted, !busy else { throw TextFailure.unavailable }
            try mounted.publish(value)
        }, { [weak self, weak mounted] in
            guard let self, let mounted, control === mounted else { return }
            unmount()
        })
    }

    /// 表格本身是唯一的滚动区域。原安装或展示失效时同步调用返回的停止动作。
    public func mountIndexList(manifest: [UInt8], page: [UInt8]) throws -> @MainActor () -> Void {
        let table = try mount { approved, _ in
            try IndexListRoot.read(manifest, page, approved)
        }
        return { [weak self, weak table] in
            guard let self, let table, content === table else { return }
            unmount()
        }
    }

    private static func scrollView(for body: UIView) -> UIScrollView {
        if let scroll = body as? UIScrollView { return scroll }
        (body as? UIStackView)?.axis = .vertical
        body.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.addSubview(body)
        let area = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            body.topAnchor.constraint(equalTo: area.topAnchor),
            body.bottomAnchor.constraint(equalTo: area.bottomAnchor),
            body.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            body.trailingAnchor.constraint(equalTo: area.trailingAnchor),
            body.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
        ])
        return scroll
    }

    private func mount<Body: UIView>(
        _ make: (TextInstallation, @MainActor () -> TextInstallation?) throws -> Body
    ) throws -> Body {
        guard !busy, picker == nil, input?.canReplace != false, control?.applying != true,
              let controller = root, let view = controller.viewIfLoaded
        else { throw TextFailure.unavailable }
        busy = true
        defer { busy = false }
        let stamp = generation
        let previous = content
        func current() -> TextInstallation? {
            let record = installation()
            guard active(stamp, controller), controller.viewIfLoaded === view,
                  content === previous, input?.canReplace != false else { return nil }
            return record
        }
        guard let approved = current() else { throw TextFailure.unavailable }
        let body = try make(approved, current)
        let scroll = Self.scrollView(for: body)
        scroll.isHidden = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        guard current() == approved else { throw TextFailure.unavailable }
        let safe = view.safeAreaLayoutGuide
        view.addSubview(scroll)
        guard active(stamp, controller), controller.viewIfLoaded === view, scroll.superview === view else {
            scroll.removeFromSuperview()
            throw TextFailure.unavailable
        }
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: safe.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])
        let table = body as? IndexListRoot
        let mounted = body as? any SceneControl
        guard current() == approved, table?.stopped != true, mounted?.stopped != true, scroll.superview === view,
              body === scroll || body.superview === scroll else {
            scroll.removeFromSuperview()
            throw TextFailure.unavailable
        }
        let installed: @MainActor () -> Bool = { [weak self, weak controller, weak view, weak scroll, weak body] in
            guard let self, let controller, let view, let scroll, let body,
                  installation() == approved, owns(stamp, controller), controller.viewIfLoaded === view,
                  content === scroll, !view.isHidden, scroll.superview === view,
                  body === scroll || body.superview === scroll, (body as? IndexListRoot)?.stopped != true,
                  body.window === window else { return false }
            return true
        }
        let exposed: @MainActor () -> Bool = { [weak self] in self?.visible == true }
        let attached: @MainActor () -> Bool = { installed() && exposed() }
        let oldControl = control
        content = scroll
        input = body as? InputRoot
        control = mounted
        oldControl?.stop()
        previous?.removeFromSuperview()
        guard attached() else {
            if content === scroll { unmount() }
            throw TextFailure.unavailable
        }
        scroll.isHidden = false
        guard attached(), !scroll.isHidden, !body.isHidden else {
            if content === scroll { unmount() }
            throw TextFailure.unavailable
        }
        input?.start(installed, visible: exposed)
        if let mounted {
            view.layoutIfNeeded()
            do {
                try mounted.start(installed) { [weak self] first in
                    guard let self else { return false }
                    // 首帧仍在 mount 内。换页、选择器进场期间不能重入派发。
                    return (first || !busy) && picker == nil && visible
                }
            } catch {
                if content === scroll { unmount() }
                throw error
            }
        }
        if let table {
            table.start(attached)
            guard attached() else {
                if content === scroll { unmount() }
                throw TextFailure.unavailable
            }
        }
        return body
    }

    private func unmount() {
        let old = content
        let editor = input
        let mounted = control
        content = nil
        input = nil
        control = nil
        mounted?.stop()
        editor?.stop()
        old?.removeFromSuperview()
    }

    private let selection = Selection<NSItemProvider>()
    private weak var source: UIControl?
    private var picker: PHPickerViewController?

    private func origin(_ sender: UIControl) -> PhotoOrigin? {
        let stamp = generation
        func ownsControl() -> Bool {
            guard let root, active(stamp, root), sender.window === window, sender.isEnabled,
                  let view = root.viewIfLoaded, sender.isDescendant(of: view) else { return false }
            // 同一窗口的子控制器也不能借根控制器发起请求。
            var current: UIView? = sender
            while let node = current {
                guard !node.isHidden, node.isUserInteractionEnabled else { return false }
                if let controller = node.next as? UIViewController { return controller === root }
                current = node.superview
            }
            return false
        }
        guard ownsControl(), let approved = installation(), let origin = photoOrigin(sender),
              origin.installation == approved.generation, installation() == approved, ownsControl()
        else { return nil }
        return origin
    }

    /// 返回 nil 表示未登记，不持有回调。登记后只按原票结算一次，可能在返回前同步结算。
    /// 只向受信适配器交接受限引用，回调中的 nil 只做清理。
    /// 读取、解码与上传须另核资格和预算。静态正文没有选择权限。
    public func selectPhoto(from sender: UIControl,
                            finish: @escaping @MainActor (PhotoTicket, PhotoReference?) -> Void) -> PhotoTicket? {
        guard !busy, picker == nil, control?.applying != true, let controller = root else { return nil }
        busy = true
        defer { busy = false }
        guard let origin = origin(sender) else { return nil }
        let stamp = generation
        guard let request = selection.beginPhoto(origin, check: { [weak self, weak sender] in
            guard let self, let sender, self.generation === stamp else { return nil }
            return self.origin(sender)
        }, finish: finish) else { return nil }
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 1
        let modal = PHPickerViewController(configuration: config)
        source = sender
        picker = modal
        modal.delegate = self
        // PHPicker 可以在 present 返回很久以后才挂到原窗。只在完成时核实。
        let presentation = PhotoPresentation { [weak self, weak modal, weak controller] appeared in
            guard let modal, Self.owns(modal, from: controller) else {
                self?.end(request, nil)
                return
            }
            guard let self, self.picker === modal, self.selection.pending === request else {
                // 进场期间 Scene 已断开，原票已结清，不能再向宿主交付。
                modal.dismiss(animated: false)
                return
            }
            modal.presentationController?.delegate = self
            if !appeared || !self.attached(modal) { self.cancelPhoto(request) }
            if self.selection.presented(request) { self.dismiss(request, nil) }
        }
        controller.present(modal, animated: true) { presentation.appeared() }
        return request
    }

    private static func owns(_ modal: PHPickerViewController, from controller: UIViewController?) -> Bool {
        guard let controller else { return false }
        return controller.presentedViewController === modal && modal.presentingViewController === controller &&
            modal.presentedViewController == nil && !modal.isBeingDismissed
    }

    private func attached(_ modal: PHPickerViewController) -> Bool {
        guard let window, let scene, let root else { return false }
        return window.windowScene === scene && window.rootViewController === root && modal.viewIfLoaded?.window === window
    }

    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard picker === self.picker, let ticket = selection.pending,
              selection.beginDismissal(ticket) else { return }
        dismiss(ticket, results.count == 1 ? results.first?.itemProvider : nil)
    }

    public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === picker,
              let ticket = selection.pending, !selection.dismissing else { return }
        end(ticket, nil)
    }

    private func dismiss(_ request: PhotoTicket, _ result: NSItemProvider?) {
        guard let picker, Self.owns(picker, from: root) else {
            end(request, nil)
            return
        }
        picker.dismiss(animated: true) { [weak self] in self?.end(request, result) }
    }

    private func end(_ request: PhotoTicket, _ result: NSItemProvider?) {
        guard selection.pending === request else { return }
        selection.settle(request, result) { source.flatMap(origin) }
        clearPicker()
        input?.refresh()
    }

    private func clearPicker() {
        picker?.delegate = nil
        picker?.presentationController?.delegate = nil
        picker = nil
        source = nil
    }

    public func cancelPhoto(_ ticket: PhotoTicket) {
        if selection.cancel(ticket) { dismiss(ticket, nil) }
    }

    /// 原安装或挂载失效时同步撤回，不能以重新回前台作为选择完成的依据。
    public func invalidate() {
        generation = NSObject()
        if let ticket = selection.pending { cancelPhoto(ticket) }
        unmount()
    }

    public func disconnect(_ closing: UIWindowScene) {
        guard closing === scene else { return }
        let owned = selection.awaitingResult ? picker : nil
        let controller = root
        scene = nil
        window = nil
        root = nil
        controlLifetime?.channel.stop()
        controlLifetime = nil
        clearPicker()
        selection.close()
        if let owned, Self.owns(owned, from: controller) { owned.dismiss(animated: false) }
        unmount()
    }
}
#endif

#if os(iOS)
import UIKit
import PhotosUI
import NowUITexts

public typealias TextInstallation = NowUITexts.TextInstallation
public typealias UTCInstant = NowUITexts.UTCInstant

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

    private func active(_ stamp: NSObject, _ controller: UIViewController) -> Bool {
        guard let scene, let window else { return false }
        return stamp === generation && controller === root && window.windowScene === scene &&
            scene.activationState == .foregroundActive && !window.isHidden &&
            window.rootViewController === controller && controller.viewIfLoaded?.window === window &&
            controller.presentedViewController == nil && !controller.isBeingDismissed
    }

    public func mountTexts(manifest: [UInt8], page: [UInt8]) throws {
        guard !busy, picker == nil, let controller = root, let view = controller.viewIfLoaded
        else { throw TextFailure.unavailable }
        busy = true
        defer { busy = false }
        let stamp = generation
        func current() -> TextInstallation? {
            let record = installation()
            return active(stamp, controller) && controller.viewIfLoaded === view ? record : nil
        }
        guard let approved = current() else { throw TextFailure.unavailable }
        let labels = try TextReader.read(manifest, page, approved, current)
        let stack = UIStackView()
        stack.axis = .vertical
        stack.translatesAutoresizingMaskIntoConstraints = false
        for item in labels {
            let label = UILabel()
            label.text = item.value
            label.numberOfLines = 0
            label.accessibilityIdentifier = String(item.reference)
            stack.addArrangedSubview(label)
        }
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        let area = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: area.topAnchor),
            stack.bottomAnchor.constraint(equalTo: area.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: area.trailingAnchor),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
        ])
        guard current() == approved else { throw TextFailure.unavailable }
        let safe = view.safeAreaLayoutGuide
        view.addSubview(scroll)
        guard active(stamp, controller), scroll.superview === view, controller.viewIfLoaded === view else {
            scroll.removeFromSuperview()
            throw TextFailure.unavailable
        }
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: safe.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])
        let previous = content
        content = scroll
        previous?.removeFromSuperview()
    }

    private let selection = Selection<NSItemProvider>()
    private weak var source: UIControl?
    private var ticket: Selection<NSItemProvider>.Ticket?
    private var picker: PHPickerViewController?
    private var finishing = false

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

    /// 只供受信的相册适配器接管系统引用。返回 true 后结算一次，nil 只做清理。
    /// 读取、解码与上传须另核资格和预算。静态正文没有选择权限。
    public func selectPhoto(from sender: UIControl,
                            finish: @escaping @MainActor (NSItemProvider?) -> Void) -> Bool {
        guard !busy, picker == nil, let controller = root else { return false }
        busy = true
        defer { busy = false }
        guard let origin = origin(sender), let request = selection.begin(origin, finish: finish)
        else { return false }
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 1
        let modal = PHPickerViewController(configuration: config)
        source = sender
        ticket = request
        picker = modal
        modal.delegate = self
        controller.present(modal, animated: true) { [weak self] in
            // 展示过渡中收到取消，待 UIKit 完成展示再收回本次面板。
            guard let self, self.ticket === request, self.selection.cancelled else { return }
            self.cancelPhoto()
        }
        guard ticket === request else { return true }
        modal.presentationController?.delegate = self
        if modal.presentingViewController !== controller { end(request, nil) }
        return true
    }

    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        guard picker === self.picker, !finishing, let ticket else { return }
        finishing = true
        let result = results.count == 1 ? results.first?.itemProvider : nil
        picker.dismiss(animated: true) { [weak self] in self?.end(ticket, result) }
    }

    public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === picker, let ticket, !finishing else { return }
        end(ticket, nil)
    }

    private func end(_ request: Selection<NSItemProvider>.Ticket, _ result: NSItemProvider?) {
        guard ticket === request else { return }
        selection.settle(request, result) { source.flatMap(origin) }
        clearPicker()
    }

    private func clearPicker() {
        picker?.delegate = nil
        picker?.presentationController?.delegate = nil
        picker = nil
        ticket = nil
        source = nil
        finishing = false
    }

    public func cancelPhoto() {
        guard let ticket else { return }
        selection.cancel()
        guard !finishing, let picker, !picker.isBeingPresented else { return }
        finishing = true
        picker.dismiss(animated: true) { [weak self] in self?.end(ticket, nil) }
    }

    /// 原安装或挂载失效时同步撤回，不能以重新回前台作为选择完成的依据。
    public func invalidate() {
        generation = NSObject()
        content?.removeFromSuperview()
        content = nil
        cancelPhoto()
    }

    public func disconnect(_ closing: UIWindowScene) {
        guard closing === scene else { return }
        let owned = finishing ? nil : picker
        scene = nil
        window = nil
        root = nil
        clearPicker()
        selection.close()
        owned?.dismiss(animated: false)
        content?.removeFromSuperview()
        content = nil
    }
}
#endif

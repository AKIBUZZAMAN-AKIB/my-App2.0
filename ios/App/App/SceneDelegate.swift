import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var bridgeViewController: CAPBridgeViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        let viewController = CAPBridgeViewController()
        bridgeViewController = viewController
        window?.rootViewController = viewController
        window?.makeKeyAndVisible()

        // The user's Dynamic Type size is honoured, within bounds (see
        // applyPageZoom). Re-apply when it changes while the app is running.
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(contentSizeCategoryDidChange),
            name: UIContentSizeCategory.didChangeNotification,
            object: nil
        )
        applyPageZoom()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        // The web view may not exist yet at connect time, and the text size may
        // have changed in Settings while the app was in the background.
        applyPageZoom()
    }

    @objc private func contentSizeCategoryDidChange() {
        applyPageZoom()
    }

    // Page zoom follows the Dynamic Type body size (17pt at the default
    // category), capped to 0.85–1.30 so the fixed-px bottom bar and the apps'
    // layouts survive the largest accessibility sizes — the same bounds the
    // Android side applies to WebView text zoom.
    private func applyPageZoom() {
        guard let webView = bridgeViewController?.webView else { return }
        let bodySize = UIFont.preferredFont(forTextStyle: .body).pointSize
        let zoom = min(1.30, max(0.85, bodySize / 17.0))
        webView.pageZoom = zoom
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

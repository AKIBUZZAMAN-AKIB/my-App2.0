import UIKit

/// Native "App info & permissions" sheet for a running mini app (iOS counterpart of
/// MiniAppControlPanel.java). It owns no policy state: every value comes from the host
/// bridge (bridge/app-browser.ts) through `request`, and every change is applied by the
/// host through the same policy functions the bridge enforces on each native call.
final class MiniAppControlPanelViewController: UITableViewController {
    typealias Request = (_ action: String, _ payload: [String: Any], _ completion: @escaping (_ result: [String: Any]?, _ error: String?) -> Void) -> Void

    private let request: Request
    private let onCloseApp: () -> Void
    private let fallbackTitle: String
    private var snapshot: [String: Any]?
    private var loadError: String?
    private var busy = false

    private enum Section: Int, CaseIterable { case about, permissions, network, safety, activity, storage, actions }

    init(title: String, request: @escaping Request, onCloseApp: @escaping () -> Void) {
        self.request = request
        self.onCloseApp = onCloseApp
        self.fallbackTitle = title
        super.init(style: .insetGrouped)
        self.title = title
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(dismissPanel))
        navigationItem.rightBarButtonItem?.accessibilityLabel = "Close app info"
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "cell")
        refresh()
    }

    @objc private func dismissPanel() { dismiss(animated: true) }

    private func refresh() {
        request("snapshot", [:]) { [weak self] result, error in
            guard let self else { return }
            self.loadError = error
            if let result { self.snapshot = result }
            self.applyTitle()
            self.tableView.reloadData()
        }
    }

    private func act(_ action: String, _ payload: [String: Any]) {
        guard !busy else { return }
        busy = true
        request(action, payload) { [weak self] result, error in
            guard let self else { return }
            self.busy = false
            if let error {
                let alert = UIAlertController(title: "Could not apply the change", message: error, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "OK", style: .default))
                self.present(alert, animated: true)
                return
            }
            if (result?["closing"] as? Bool) == true { self.dismiss(animated: true); return }
            if let next = result?["snapshot"] as? [String: Any] { self.snapshot = next }
            self.tableView.reloadData()
        }
    }

    private func applyTitle() {
        let app = snapshot?["app"] as? [String: Any]
        title = (app?["name"] as? String) ?? fallbackTitle
    }

    private var app: [String: Any] { snapshot?["app"] as? [String: Any] ?? [:] }
    private var capabilities: [[String: Any]] { snapshot?["capabilities"] as? [[String: Any]] ?? [] }
    private var network: [String: Any] { snapshot?["network"] as? [String: Any] ?? [:] }
    private var hosts: [[String: Any]] { network["hosts"] as? [[String: Any]] ?? [] }
    private var audit: [String: Any] { snapshot?["audit"] as? [String: Any] ?? [:] }
    private var auditEntries: [[String: Any]] { audit["entries"] as? [[String: Any]] ?? [] }
    private var storage: [String: Any] { snapshot?["storage"] as? [String: Any] ?? [:] }
    /// App size / Data / Cache / Total first (when measured), then the per-store counts.
    private var storageRows: [[String: Any]] { (storage["summary"] as? [[String: Any]] ?? []) + (storage["rows"] as? [[String: Any]] ?? []) }
    private var sandboxOn: Bool { (snapshot?["sandbox"] as? Bool) == true }

    private var aboutRows: [(String, String)] {
        var rows: [(String, String)] = [("App ID", app["id"] as? String ?? "")]
        if let v = app["version"] as? String, !v.isEmpty { rows.append(("Version", v)) }
        if let d = app["description"] as? String, !d.isEmpty { rows.append(("Description", d)) }
        rows.append(("Integrity", app["integrityShort"] as? String ?? ""))
        rows.append(("Package", ByteCountFormatter.string(fromByteCount: Int64(app["totalBytes"] as? Int ?? 0), countStyle: .file) + " · \(app["fileCount"] as? Int ?? 0) files"))
        return rows
    }

    // MARK: table

    override func numberOfSections(in tableView: UITableView) -> Int { snapshot == nil ? 1 : Section.allCases.count }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        guard snapshot != nil, let s = Section(rawValue: section) else { return nil }
        switch s {
        case .about: return "About"
        case .permissions: return "Permissions"
        case .network: return "Network"
        case .safety: return "Safety"
        case .activity: return "Recent activity"
        case .storage: return "Storage"
        case .actions: return nil
        }
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        guard snapshot != nil, let s = Section(rawValue: section) else { return loadError }
        switch s {
        case .permissions: return "Allow: runs without asking. Ask: you confirm each use. Block: always refused. Changes apply immediately."
        case .network: return "Apps work like a normal browser unless you restrict them. Blocked sites are refused in every mode; \"Only allow\" switches the app to approved sites. Changes close the app; open it again to use the new rule."
        case .activity: return "\(audit["total"] as? Int ?? 0) native calls logged"
        case .safety: return sandboxOn ? "Sandbox mode is on: no internet and the sensitive permissions are off. Turning it off restores your earlier choices." : "Sandbox mode runs the app with no internet and every sensitive permission off. Changing it closes the app. Reset puts every allowed permission back to Ask."
        case .storage: return (storage["warning"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        default: return nil
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        guard snapshot != nil, let s = Section(rawValue: section) else { return 1 }
        switch s {
        case .about: return aboutRows.count
        case .permissions: return capabilities.count
        case .network: return 4 + max(1, hosts.count)
        case .activity: return max(1, auditEntries.count) + (auditEntries.isEmpty ? 0 : 1)
        case .safety: return 2
        case .storage: return storageRows.count + 2
        case .actions: return 1
        }
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        cell.textLabel?.numberOfLines = 0
        cell.detailTextLabel?.numberOfLines = 0
        cell.detailTextLabel?.textColor = .secondaryLabel
        cell.selectionStyle = .none
        guard snapshot != nil, let s = Section(rawValue: indexPath.section) else {
            cell.textLabel?.text = loadError == nil ? "Loading app details…" : "Try again"
            cell.textLabel?.textColor = loadError == nil ? .secondaryLabel : .tintColor
            cell.selectionStyle = loadError == nil ? .none : .default
            return cell
        }
        switch s {
        case .about:
            let row = aboutRows[indexPath.row]
            cell.textLabel?.text = row.1.isEmpty ? "—" : row.1
            cell.detailTextLabel?.text = row.0
        case .permissions:
            let cap = capabilities[indexPath.row]
            let label = cap["label"] as? String ?? ""
            var tag = (cap["requested"] as? Bool) == true ? "Requested by the app" : "Not requested by the app"
            if let calls = cap["calls"] as? Int, calls > 0 { tag += " · used \(calls)×" }
            cell.textLabel?.text = label
            cell.detailTextLabel?.text = [(cap["description"] as? String) ?? "", tag].filter { !$0.isEmpty }.joined(separator: "\n")
            let control = UISegmentedControl(items: ["Allow", "Ask", "Block"])
            control.selectedSegmentIndex = ["allow", "ask", "block"].firstIndex(of: cap["decision"] as? String ?? "block") ?? 2
            control.accessibilityLabel = "\(label) permission"
            control.tag = indexPath.row
            control.addTarget(self, action: #selector(capabilityChanged(_:)), for: .valueChanged)
            cell.accessoryView = control
        case .network:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Mode"
                let control = UISegmentedControl(items: ["Offline", "Approved", "Full"])
                control.selectedSegmentIndex = ["sandboxed", "hosts", "full"].firstIndex(of: network["mode"] as? String ?? "full") ?? 2
                control.accessibilityLabel = "Network mode"
                control.addTarget(self, action: #selector(networkChanged(_:)), for: .valueChanged)
                cell.accessoryView = control
            } else if indexPath.row == 1 || indexPath.row == 2 {
                let blocked = indexPath.row == 1
                let list = (network[blocked ? "blockedHosts" : "allowedHosts"] as? [String]) ?? []
                cell.textLabel?.text = blocked ? "Blocked sites" : "Only allow"
                cell.detailTextLabel?.text = list.isEmpty ? (blocked ? "None" : "Not set") : list.prefix(4).joined(separator: ", ") + (list.count > 4 ? " +\(list.count - 4)" : "")
                cell.accessoryType = .disclosureIndicator
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
            } else if indexPath.row == 3 {
                cell.textLabel?.text = "\(network["totalRequests"] as? Int ?? 0)"
                cell.detailTextLabel?.text = "Requests seen"
            } else if hosts.isEmpty {
                cell.textLabel?.text = "No network traffic recorded yet."
                cell.textLabel?.textColor = .secondaryLabel
            } else {
                let host = hosts[indexPath.row - 4]
                let blocked = (host["blocked"] as? Bool) == true
                cell.textLabel?.text = host["host"] as? String
                var detail = "\(host["count"] as? Int ?? 0) requests"
                if let seen = host["lastSeen"] as? String, !seen.isEmpty { detail += " · last \(seen)" }
                if blocked { detail += " · blocked" }
                cell.detailTextLabel?.text = detail
                if blocked { cell.detailTextLabel?.textColor = .systemRed }
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
                cell.accessibilityHint = blocked ? "Unblock this site" : "Block this site"
            }
        case .safety:
            if indexPath.row == 0 {
                cell.textLabel?.text = "Sandbox mode"
                let toggle = UISwitch()
                toggle.isOn = sandboxOn
                toggle.accessibilityLabel = "Sandbox mode"
                toggle.addTarget(self, action: #selector(sandboxChanged(_:)), for: .valueChanged)
                cell.accessoryView = toggle
            } else {
                cell.textLabel?.text = "Reset all permissions"
                cell.textLabel?.textColor = .tintColor
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
            }
        case .activity:
            if auditEntries.isEmpty {
                cell.textLabel?.text = "No native API calls yet."
                cell.textLabel?.textColor = .secondaryLabel
            } else if indexPath.row == auditEntries.count {
                cell.textLabel?.text = "Clear activity log"
                cell.textLabel?.textColor = .tintColor
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
            } else {
                let e = auditEntries[indexPath.row]
                cell.textLabel?.text = e["method"] as? String
                cell.textLabel?.font = .monospacedSystemFont(ofSize: 15, weight: .regular)
                let error = (e["error"] as? String).flatMap { $0.isEmpty ? nil : " · \($0)" } ?? ""
                cell.detailTextLabel?.text = "\(e["outcomeLabel"] as? String ?? "") · \(e["timestamp"] as? String ?? "") · \(e["durationMs"] as? Int ?? 0) ms\(error)"
                if (e["outcome"] as? String) != "success" { cell.detailTextLabel?.textColor = .systemRed }
            }
        case .storage:
            if indexPath.row < storageRows.count {
                let row = storageRows[indexPath.row]
                cell.textLabel?.text = row["value"] as? String
                cell.detailTextLabel?.text = row["label"] as? String
            } else if indexPath.row == storageRows.count {
                cell.textLabel?.text = "Clear cache"
                cell.textLabel?.textColor = .tintColor
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
            } else {
                cell.textLabel?.text = "Clear app data"
                cell.textLabel?.textColor = .systemRed
                cell.selectionStyle = .default
                cell.accessibilityTraits = .button
            }
        case .actions:
            cell.textLabel?.text = "Close app"
            cell.textLabel?.textColor = .tintColor
            cell.textLabel?.textAlignment = .center
            cell.textLabel?.font = .preferredFont(forTextStyle: .headline)
            cell.selectionStyle = .default
            cell.accessibilityTraits = .button
        }
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard snapshot != nil, let s = Section(rawValue: indexPath.section) else {
            if loadError != nil { loadError = nil; tableView.reloadData(); refresh() }
            return
        }
        switch s {
        case .network where indexPath.row == 1 || indexPath.row == 2:
            editSiteList(blocked: indexPath.row == 1)
        case .activity where !auditEntries.isEmpty && indexPath.row == auditEntries.count:
            act("clearActivity", [:])
        case .network where indexPath.row >= 4 && indexPath.row - 4 < hosts.count:
            let host = hosts[indexPath.row - 4]
            let name = host["host"] as? String ?? ""
            let blocked = (host["blocked"] as? Bool) == true
            let sheet = UIAlertController(title: name, message: blocked ? "This site is blocked for this app." : "Block this app from reaching this site (subdomains included)? This closes the app.", preferredStyle: .actionSheet)
            sheet.addAction(UIAlertAction(title: blocked ? "Unblock" : "Block", style: blocked ? .default : .destructive) { [weak self] _ in
                self?.act("setHostBlocked", ["host": name, "blocked": !blocked])
            })
            sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            if let popover = sheet.popoverPresentationController, let cell = tableView.cellForRow(at: indexPath) { popover.sourceView = cell; popover.sourceRect = cell.bounds }
            present(sheet, animated: true)
        case .safety where indexPath.row == 1:
            let name = app["name"] as? String ?? fallbackTitle
            let alert = UIAlertController(title: "Reset permissions for \(name)?", message: "Everything you allowed goes back to \"Ask\", so the app has to ask again. Blocked permissions stay blocked.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            alert.addAction(UIAlertAction(title: "Reset", style: .destructive) { [weak self] _ in self?.act("resetPermissions", [:]) })
            present(alert, animated: true)
        case .storage where indexPath.row == storageRows.count:
            let name = app["name"] as? String ?? fallbackTitle
            let alert = UIAlertController(title: "Clear cache for \(name)?", message: "This deletes cached files. Saved data is kept. If the app is open, it closes first.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            alert.addAction(UIAlertAction(title: "Clear cache", style: .default) { [weak self] _ in self?.act("clearCache", [:]) })
            present(alert, animated: true)
        case .storage where indexPath.row == storageRows.count + 1:
            let name = app["name"] as? String ?? fallbackTitle
            let alert = UIAlertController(title: "Clear data for \(name)?", message: "This closes the app and permanently deletes its saved files, preferences, secure storage, databases and site storage. Permissions and the installed package are kept.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            alert.addAction(UIAlertAction(title: "Clear data", style: .destructive) { [weak self] _ in self?.act("clearData", [:]) })
            present(alert, animated: true)
        case .actions:
            dismiss(animated: true) { [onCloseApp] in onCloseApp() }
        default: break
        }
    }

    @objc private func capabilityChanged(_ sender: UISegmentedControl) {
        guard sender.tag < capabilities.count else { return }
        let id = capabilities[sender.tag]["id"] as? String ?? ""
        act("setCapability", ["capability": id, "decision": ["allow", "ask", "block"][sender.selectedSegmentIndex]])
    }

    /// Lets the user type a site list (one per line, or comma separated). Saving the "only
    /// allow" list also switches the app to approved sites so the list takes effect.
    private func editSiteList(blocked: Bool) {
        let current = (network[blocked ? "blockedHosts" : "allowedHosts"] as? [String]) ?? []
        let alert = UIAlertController(
            title: blocked ? "Blocked sites" : "Only allow these sites",
            message: blocked ? "This app can never reach these sites (subdomains included). Separate sites with commas, e.g. ads.example.com" : "The app will reach only these sites. Separate sites with commas, e.g. api.example.com, *.example.com",
            preferredStyle: .alert)
        alert.addTextField { field in
            field.text = current.joined(separator: ", ")
            field.placeholder = "example.com"
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        let action = blocked ? "setBlockedHosts" : "setAllowedHosts"
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Clear", style: .destructive) { [weak self] _ in self?.act(action, ["hosts": [String]()]) })
        alert.addAction(UIAlertAction(title: "Save", style: .default) { [weak self, weak alert] _ in
            let raw = alert?.textFields?.first?.text ?? ""
            let hosts = raw.components(separatedBy: CharacterSet(charactersIn: ", \n\t")).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            var payload: [String: Any] = ["hosts": hosts]
            if !blocked && !hosts.isEmpty { payload["mode"] = "hosts" }
            self?.act(action, payload)
        })
        present(alert, animated: true)
    }

    @objc private func sandboxChanged(_ sender: UISwitch) {
        act("setSandbox", ["enabled": sender.isOn])
    }

    @objc private func networkChanged(_ sender: UISegmentedControl) {
        act("setNetworkMode", ["mode": ["sandboxed", "hosts", "full"][sender.selectedSegmentIndex]])
    }
}

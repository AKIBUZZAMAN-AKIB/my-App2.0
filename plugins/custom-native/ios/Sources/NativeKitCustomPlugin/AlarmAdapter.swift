import Foundation
import UserNotifications
#if canImport(AlarmKit)
import AlarmKit
import SwiftUI

@available(iOS 26.0, *)
private struct NativeKitAlarmMetadata: AlarmMetadata {}
#endif

/// iOS alarms.
///
/// On iOS 26+ (built with an SDK that has AlarmKit) alarms go through
/// AlarmKit: they ring through Focus and the silent switch, like the Clock
/// app. That path needs `NSAlarmKitUsageDescription` in Info.plist — the
/// native config generator writes it when `ios.alarmKitOnIOS26` is on — plus
/// the user's AlarmKit authorization. Every other case (older iOS, an SDK
/// without AlarmKit, authorization denied, an AlarmKit scheduling error)
/// falls back to time-sensitive local notifications, which are a single
/// ding that Focus can still hold back. Results always say which path was
/// really used (`exact` / `platformMode`), matching the Android fields.
///
/// `kind: "reminder"` never goes through AlarmKit, even when it is
/// authorized: a reminder is a notification, not a ringing alarm (no
/// snooze). It reports `platformMode: "local-notification"` — deliberate,
/// not a fallback — and `exact: false`: Android arms a reminder exactly
/// through AlarmManager and only posts a notification when it fires, but
/// iOS gives no exact-delivery guarantee for a notification, so claiming
/// exact here would be dishonest.
final class NativeKitAlarmAdapter {
    private let defaultsKey = "nativekit.alarms"
    private let lock = NSLock()
    /// Snooze length offered on the AlarmKit alert (the Clock app uses 9).
    private let snoozeMinutes = 9
    /// Occurrences pre-scheduled for a repeat interval that AlarmKit /
    /// notifications cannot express as a calendar recurrence. On the
    /// notification path each occurrence is one pending notification,
    /// and iOS caps the whole app at 64 pending notifications (shared
    /// with every other feature), so four such series alone exhaust the
    /// cap and iOS may drop requests beyond it. That is reported, not
    /// hidden: the record carries `scheduledNotificationCount` and
    /// list() adds `pendingNotificationCount`. The cap is not
    /// redesigned here.
    private let seriesOccurrenceCap = 16

    // MARK: - Capabilities & authorization

    /// Honest capability report: `alarmKit`/`exact` are true only when
    /// AlarmKit is available on this OS *and* the user authorized it.
    /// `alarmKitAvailable` separately says the OS could do it at all.
    func capabilities(completion: @escaping ([String: Any]) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let notificationStatus: String
            switch settings.authorizationStatus {
            case .authorized: notificationStatus = "authorized"
            case .denied: notificationStatus = "denied"
            case .notDetermined: notificationStatus = "notDetermined"
            case .provisional: notificationStatus = "provisional"
            case .ephemeral: notificationStatus = "ephemeral"
            @unknown default: notificationStatus = "unknown"
            }
            var result: [String: Any] = [
                "platform": "ios",
                "exact": false,
                "fullScreen": false,
                "alarmKit": false,
                "alarmKitAvailable": false,
                "authorization": "unavailable",
                "fallback": "local-notification",
                "mode": "local-notification-fallback",
                "notificationsEnabled": settings.authorizationStatus == .authorized
                    || settings.authorizationStatus == .provisional
                    || settings.authorizationStatus == .ephemeral,
                "notificationAuthorization": notificationStatus,
            ]
            if #available(iOS 26.0, *) {
                #if canImport(AlarmKit)
                let state = AlarmManager.shared.authorizationState
                let authorized = state == .authorized
                result["alarmKitAvailable"] = true
                result["alarmKit"] = authorized
                result["exact"] = authorized
                result["authorization"] = Self.authorizationName(state)
                result["fallback"] = authorized ? "none" : "local-notification"
                result["mode"] = authorized ? "alarmkit" : "local-notification-fallback"
                #endif
            }
            completion(result)
        }
    }

    #if canImport(AlarmKit)
    @available(iOS 26.0, *)
    private static func authorizationName(_ state: AlarmManager.AuthorizationState) -> String {
        switch state {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }
    #endif

    /// Asks for the best alarm access this OS offers and always resolves
    /// with the resulting capabilities (denial is reported in the result,
    /// not as a rejection, so callers can read `exact` either way). When
    /// AlarmKit is unavailable or denied it asks for notification access
    /// instead, so the fallback path can actually deliver.
    func requestAuthorization(completion: @escaping ([String: Any]) -> Void) {
        if #available(iOS 26.0, *) {
            #if canImport(AlarmKit)
            Task {
                var state = AlarmManager.shared.authorizationState
                if state == .notDetermined {
                    state = (try? await AlarmManager.shared.requestAuthorization()) ?? .denied
                }
                if state == .authorized {
                    self.capabilities(completion: completion)
                } else {
                    self.requestNotificationAuthorization {
                        self.capabilities(completion: completion)
                    }
                }
            }
            return
            #endif
        }
        requestNotificationAuthorization {
            self.capabilities(completion: completion)
        }
    }

    private func requestNotificationAuthorization(completion: @escaping () -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
            completion()
        }
    }

    // MARK: - Scheduling

    private struct RepeatPlan {
        /// "none" | "daily" | "weekly" (true calendar recurrence) | "series"
        /// (a bounded run of pre-scheduled occurrences).
        let mode: String
        let occurrences: [Date]
    }

    /// AlarmKit and repeating notifications only recur by calendar (daily /
    /// weekly at a clock time). An arbitrary `repeatIntervalMinutes` is
    /// therefore pre-scheduled as a bounded series starting exactly at the
    /// requested time; the record says how many occurrences were armed
    /// (`repeatScheduledCount` / `repeatUntil`) instead of promising an
    /// endless repeat. Daily/weekly repeats use real recurrence, but only
    /// when the first occurrence really is the next such clock time —
    /// otherwise a relative schedule would fire earlier than requested.
    private func repeatPlan(date: Date, repeatMinutes: Double) -> RepeatPlan {
        guard repeatMinutes > 0 else { return RepeatPlan(mode: "none", occurrences: [date]) }
        let calendar = Calendar.current
        let parts = calendar.dateComponents([.hour, .minute, .second, .weekday], from: date)
        if repeatMinutes == 1440 || repeatMinutes == 10080,
           parts.second == 0, let hour = parts.hour, let minute = parts.minute {
            var match = DateComponents()
            match.hour = hour
            match.minute = minute
            match.second = 0
            if repeatMinutes == 10080 { match.weekday = parts.weekday }
            if let next = calendar.nextDate(after: Date(), matching: match, matchingPolicy: .nextTime),
               abs(next.timeIntervalSince(date)) < 1 {
                return RepeatPlan(mode: repeatMinutes == 1440 ? "daily" : "weekly", occurrences: [date])
            }
        }
        let interval = max(60, repeatMinutes * 60)
        let occurrences = (0..<seriesOccurrenceCap).map {
            date.addingTimeInterval(Double($0) * interval)
        }
        return RepeatPlan(mode: "series", occurrences: occurrences)
    }

    func schedule(options: [String: Any], completion: @escaping (Result<[String: Any], Error>) -> Void) {
        guard let id = options["id"] as? String,
              let title = options["title"] as? String,
              let milliseconds = (options["at"] as? NSNumber)?.doubleValue else {
            completion(.failure(NSError(domain: "NativeKitAlarm", code: 3, userInfo: [NSLocalizedDescriptionKey: "id, title and numeric at are required"])))
            return
        }
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        guard date > Date() else {
            completion(.failure(NSError(domain: "NativeKitAlarm", code: 4, userInfo: [NSLocalizedDescriptionKey: "Alarm time must be in the future"])))
            return
        }
        let repeatMinutes = max(0, (options["repeatIntervalMinutes"] as? NSNumber)?.doubleValue ?? 0)
        let plan = repeatPlan(date: date, repeatMinutes: repeatMinutes)
        // "reminder" is notification-only; anything else is a ringing
        // alarm (same normalization as Android). A reminder bypasses
        // AlarmKit entirely below, so it never rings as a full alarm and
        // never offers snooze.
        let kind = (options["kind"] as? String) == "reminder" ? "reminder" : "alarm"
        let isReminder = kind == "reminder"
        var record = options
        record["kind"] = kind
        // list() computes nextAt / pendingNotificationCount fresh; a
        // stored copy would go stale and leak into later list() rows.
        record.removeValue(forKey: "nextAt")
        record.removeValue(forKey: "pendingNotificationCount")
        record["scheduledAt"] = milliseconds
        record["repeatIntervalMinutes"] = repeatMinutes
        record["repeatMode"] = plan.mode
        record["exact"] = false
        // A reminder's notification is the intended path, not a
        // fallback; exact stays false either way (see the class doc).
        record["platformMode"] = isReminder ? "local-notification" : "local-notification-fallback"
        record["snoozeMinutes"] = 0
        record["scheduledNotificationCount"] = 0
        if plan.mode == "series" {
            record["repeatScheduledCount"] = plan.occurrences.count
            if let last = plan.occurrences.last {
                record["repeatUntil"] = last.timeIntervalSince1970 * 1000
            }
        }
        // Re-arming an existing id (calendar reconcile does this) must not
        // leave the previous AlarmKit alarm / notifications armed beside
        // the new one. The old record is cancelled only after the new
        // schedule succeeds, so a failed re-arm keeps the old alarm.
        let previous = records()[id]

        if !isReminder {
            if #available(iOS 26.0, *) {
                #if canImport(AlarmKit)
                Task {
                    await self.scheduleAlarmKit(
                        record: record, id: id, title: title, date: date,
                        plan: plan, previous: previous, completion: completion)
                }
                return
                #endif
            }
        }
        scheduleNotification(
            record: record, id: id, title: title, date: date,
            plan: plan, previous: previous, completion: completion)
    }

    #if canImport(AlarmKit)
    @available(iOS 26.0, *)
    private func scheduleAlarmKit(
        record: [String: Any], id: String, title: String, date: Date,
        plan: RepeatPlan, previous: [String: Any]?,
        completion: @escaping (Result<[String: Any], Error>) -> Void
    ) async {
        var state = AlarmManager.shared.authorizationState
        if state == .notDetermined {
            state = (try? await AlarmManager.shared.requestAuthorization()) ?? .denied
        }
        guard state == .authorized else {
            scheduleNotification(
                record: record, id: id, title: title, date: date,
                plan: plan, previous: previous, completion: completion)
            return
        }
        let stop = AlarmButton(text: "Stop", textColor: .white, systemImageName: "stop.circle.fill")
        let snooze = AlarmButton(text: "Snooze", textColor: .white, systemImageName: "bell.slash.fill")
        let alert = AlarmPresentation.Alert(
            title: LocalizedStringResource(stringLiteral: title),
            stopButton: stop,
            secondaryButton: snooze,
            secondaryButtonBehavior: .countdown)
        let countdown = AlarmPresentation.Countdown(
            title: LocalizedStringResource(stringLiteral: title),
            pauseButton: AlarmButton(text: "Pause", textColor: .white, systemImageName: "pause.fill"))
        let paused = AlarmPresentation.Paused(
            title: LocalizedStringResource(stringLiteral: title),
            resumeButton: AlarmButton(text: "Resume", textColor: .white, systemImageName: "play.fill"))
        let attributes = AlarmAttributes<NativeKitAlarmMetadata>(
            presentation: AlarmPresentation(alert: alert, countdown: countdown, paused: paused),
            tintColor: .blue)

        func arm(_ uuid: UUID, _ schedule: Alarm.Schedule) async throws {
            // postAlert is the snooze: tapping Snooze re-alerts after it.
            let configuration = AlarmManager.AlarmConfiguration(
                countdownDuration: Alarm.CountdownDuration(
                    preAlert: nil, postAlert: TimeInterval(snoozeMinutes * 60)),
                schedule: schedule,
                attributes: attributes,
                sound: .default)
            _ = try await AlarmManager.shared.schedule(id: uuid, configuration: configuration)
        }

        var uuids: [UUID] = []
        do {
            if plan.mode == "daily" || plan.mode == "weekly" {
                let parts = Calendar.current.dateComponents([.hour, .minute, .weekday], from: date)
                let weekdays: [Locale.Weekday] = plan.mode == "daily"
                    ? [.sunday, .monday, .tuesday, .wednesday, .thursday, .friday, .saturday]
                    : [Self.localeWeekday(parts.weekday ?? 2)]
                let schedule = Alarm.Schedule.relative(.init(
                    time: .init(hour: parts.hour ?? 0, minute: parts.minute ?? 0),
                    repeats: .weekly(weekdays)))
                let uuid = UUID()
                uuids.append(uuid)
                try await arm(uuid, schedule)
            } else {
                for occurrence in plan.occurrences {
                    let uuid = UUID()
                    uuids.append(uuid)
                    try await arm(uuid, .fixed(occurrence))
                }
            }
        } catch {
            // Never leave a half-armed series behind; the notification
            // fallback below arms the whole plan instead.
            for uuid in uuids { try? AlarmManager.shared.cancel(id: uuid) }
            scheduleNotification(
                record: record, id: id, title: title, date: date,
                plan: plan, previous: previous, completion: completion)
            return
        }

        var final = record
        final["exact"] = true
        final["platformMode"] = "alarmkit"
        final["snoozeMinutes"] = snoozeMinutes
        final["platformId"] = uuids.first?.uuidString ?? ""
        final["platformIds"] = uuids.map { $0.uuidString }
        final["notificationIds"] = [String]()
        cancelPrevious(previous, id: id, keepingPlatform: Set(uuids), keepingNotifications: [])
        put(final, id: id)
        completion(.success(final))
    }

    @available(iOS 26.0, *)
    private static func localeWeekday(_ weekday: Int) -> Locale.Weekday {
        // Calendar weekday: 1 = Sunday … 7 = Saturday.
        switch weekday {
        case 1: return .sunday
        case 2: return .monday
        case 3: return .tuesday
        case 4: return .wednesday
        case 5: return .thursday
        case 6: return .friday
        default: return .saturday
        }
    }
    #endif

    private func scheduleNotification(
        record: [String: Any], id: String, title: String, date: Date,
        plan: RepeatPlan, previous: [String: Any]?,
        completion: @escaping (Result<[String: Any], Error>) -> Void
    ) {
        let isReminder = (record["kind"] as? String) == "reminder"
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            guard granted else {
                // A reminder never tried AlarmKit, so its failure must
                // not claim AlarmKit was unavailable/denied.
                completion(.failure(error ?? NSError(
                    domain: "NativeKitAlarm", code: 5,
                    userInfo: [NSLocalizedDescriptionKey: isReminder
                        ? "Local Notification permission was not granted"
                        : "AlarmKit unavailable/denied and Local Notification permission was not granted"])))
                return
            }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = record["body"] as? String ?? ""
            content.sound = .default
            content.threadIdentifier = id
            content.userInfo = ["alarmId": id]
            if #available(iOS 15.0, *) {
                // Breaks through Focus only with the Time Sensitive
                // Notifications entitlement; without it iOS delivers this
                // at the normal level. The entitlement is a signing /
                // capability step, not something this code can grant.
                content.interruptionLevel = .timeSensitive
                content.relevanceScore = 1.0
            }

            let calendar = Calendar.current
            // Fresh identifiers for every arming. center.add replaces a
            // pending request with the same identifier, so reusing
            // id / id#1… meant a re-arm first overwrote the old alarm's
            // notifications and the error cleanup below then removed
            // them — a failed re-arm destroyed the old alarm. With a
            // per-arming token the old requests stay untouched until
            // the new schedule succeeds and cancelPrevious removes
            // them. Identifiers are stored in the record
            // (notificationIds); cancel/list/stop use the stored ones
            // and never parse an identifier back apart.
            let armToken = UUID().uuidString
            func identifier(_ index: Int) -> String { "\(id)#\(armToken)#\(index)" }
            var requests: [UNNotificationRequest] = []
            if plan.mode == "daily" || plan.mode == "weekly" {
                var match = calendar.dateComponents([.hour, .minute, .second], from: date)
                if plan.mode == "weekly" {
                    match.weekday = calendar.component(.weekday, from: date)
                }
                let trigger = UNCalendarNotificationTrigger(dateMatching: match, repeats: true)
                requests.append(UNNotificationRequest(identifier: identifier(0), content: content, trigger: trigger))
            } else {
                // First occurrence exactly at the requested time, then one
                // request per repeat. (A single repeating time-interval
                // trigger would first fire one interval from *now*.)
                for (index, occurrence) in plan.occurrences.enumerated() {
                    let match = calendar.dateComponents(
                        [.year, .month, .day, .hour, .minute, .second], from: occurrence)
                    let trigger = UNCalendarNotificationTrigger(dateMatching: match, repeats: false)
                    requests.append(UNNotificationRequest(
                        identifier: identifier(index), content: content, trigger: trigger))
                }
            }

            let center = UNUserNotificationCenter.current()
            let group = DispatchGroup()
            let errorLock = NSLock()
            var firstError: Error?
            for request in requests {
                group.enter()
                center.add(request) { addError in
                    if let addError {
                        errorLock.lock()
                        if firstError == nil { firstError = addError }
                        errorLock.unlock()
                    }
                    group.leave()
                }
            }
            group.notify(queue: .global()) {
                let identifiers = requests.map { $0.identifier }
                if let firstError {
                    // Only this arming's fresh identifiers are removed;
                    // the previous alarm's requests were never replaced
                    // (different identifiers), so it stays armed.
                    center.removePendingNotificationRequests(withIdentifiers: identifiers)
                    completion(.failure(firstError))
                    return
                }
                var final = record
                final["exact"] = false
                final["platformMode"] = isReminder ? "local-notification" : "local-notification-fallback"
                final["snoozeMinutes"] = 0
                final["platformId"] = ""
                final["platformIds"] = [String]()
                final["notificationIds"] = identifiers
                // How much of the shared 64 pending-notification cap
                // this alarm holds (a series holds up to 16).
                final["scheduledNotificationCount"] = identifiers.count
                self.cancelPrevious(
                    previous, id: id, keepingPlatform: [], keepingNotifications: Set(identifiers))
                self.put(final, id: id)
                completion(.success(final))
            }
        }
    }

    // MARK: - Cancel / stop / list

    func cancel(id: String) throws {
        if let record = records()[id] {
            cancelPlatform(
                record, fallbackNotificationId: id,
                keepingPlatform: [], keepingNotifications: [])
        } else {
            // Unknown id: the record (which holds the stored
            // identifiers) is already gone, so only a stray legacy
            // request that used the id itself can still be cleared.
            UNUserNotificationCenter.current()
                .removePendingNotificationRequests(withIdentifiers: [id])
        }
        removeRecord(id: id)
    }

    func stop(id: String?) {
        let all = records()
        let selected: [String: [String: Any]]
        if let id {
            // An unknown id stops nothing else — it must not stop every
            // alarm just because its record is already gone.
            selected = all[id].map { [id: $0] } ?? [:]
            if selected.isEmpty {
                UNUserNotificationCenter.current()
                    .removeDeliveredNotifications(withIdentifiers: [id])
                return
            }
        } else {
            selected = all
        }
        if #available(iOS 26.0, *) {
            #if canImport(AlarmKit)
            // Stop only what is ringing (or snoozing/paused). Stopping a
            // still-scheduled series occurrence would delete that future
            // occurrence, which Android's stop-ringing does not do.
            let live: Set<UUID>?
            if let snapshot = try? AlarmManager.shared.alarms {
                live = Set(snapshot
                    .filter { $0.state == .alerting || $0.state == .countdown || $0.state == .paused }
                    .map { $0.id })
            } else {
                live = nil
            }
            for (_, record) in selected {
                for uuid in platformIds(record) where live?.contains(uuid) ?? true {
                    // One-shot alarms are deleted by stop; a daily/weekly
                    // alarm is rescheduled to its next occurrence.
                    try? AlarmManager.shared.stop(id: uuid)
                }
            }
            #endif
        }
        let delivered = selected.flatMap { notificationIds($0.value, fallbackId: $0.key) }
        UNUserNotificationCenter.current()
            .removeDeliveredNotifications(withIdentifiers: delivered)
    }

    /// Stored alarms, each with `armed` when it can be verified against
    /// the system (AlarmKit snapshot / pending notifications) — the same
    /// field Android reports, so reconcile can re-arm an alarm the system
    /// no longer holds. `armed` is omitted when verification is
    /// unavailable rather than guessed. Each row also gets `nextAt`
    /// (next future occurrence, epoch ms) when one is left;
    /// `scheduledAt` stays the first occurrence for compatibility, so a
    /// recurring alarm whose first occurrence is past must be read by
    /// `nextAt`, not as overdue. `nextAt` is omitted when nothing is
    /// left (one-shot fired, series exhausted). Notification-path rows
    /// also get `pendingNotificationCount`: how many of their stored
    /// requests the system still holds (against the shared 64 cap).
    func list(completion: @escaping ([[String: Any]]) -> Void) {
        pruneExpired()
        let stored = records()
        let now = Date()
        UNUserNotificationCenter.current().getPendingNotificationRequests { pending in
            let pendingIds = Set(pending.map { $0.identifier })
            var alarmKitIds: Set<UUID>?
            if #available(iOS 26.0, *) {
                #if canImport(AlarmKit)
                if let snapshot = try? AlarmManager.shared.alarms {
                    alarmKitIds = Set(snapshot.map { $0.id })
                }
                #endif
            }
            let result = stored.map { (id, record) -> [String: Any] in
                var row = record
                if let nextAt = self.nextOccurrence(record: record, now: now) {
                    row["nextAt"] = nextAt
                } else {
                    row.removeValue(forKey: "nextAt")
                }
                if (record["platformMode"] as? String) == "alarmkit" {
                    row.removeValue(forKey: "pendingNotificationCount")
                    if let alarmKitIds {
                        row["armed"] = self.platformIds(record).contains { alarmKitIds.contains($0) }
                    }
                } else {
                    let ids = self.notificationIds(record, fallbackId: id)
                    row["armed"] = ids.contains { pendingIds.contains($0) }
                    row["pendingNotificationCount"] = ids.filter { pendingIds.contains($0) }.count
                }
                return row
            }
            completion(result)
        }
    }

    /// Drops records whose last occurrence is long past, so `list()` does
    /// not report alarms that already fired and will never fire again.
    /// Daily/weekly recurrences and legacy repeating notifications (which
    /// repeat indefinitely) are kept.
    private func pruneExpired() {
        let cutoff = Date().addingTimeInterval(-24 * 60 * 60).timeIntervalSince1970 * 1000
        for (id, record) in records() {
            let mode = record["repeatMode"] as? String
            if mode == "daily" || mode == "weekly" { continue }
            let repeatMinutes = (record["repeatIntervalMinutes"] as? NSNumber)?.doubleValue ?? 0
            if mode == nil, repeatMinutes > 0,
               (record["platformMode"] as? String) != "alarmkit" { continue }
            let lastFire = (record["repeatUntil"] as? NSNumber)?.doubleValue
                ?? (record["scheduledAt"] as? NSNumber)?.doubleValue
                ?? 0
            if lastFire > 0, lastFire < cutoff { removeRecord(id: id) }
        }
    }

    /// Next future occurrence (epoch ms) for a stored record, or nil
    /// when nothing is left. Daily/weekly step by calendar days so the
    /// clock time survives DST, matching the recurrence actually armed;
    /// a series steps by the fixed interval it was armed with and stops
    /// at its scheduled count / last occurrence. Legacy records with no
    /// repeatMode but a repeat interval repeat indefinitely (the same
    /// assumption pruneExpired makes), so they step by interval with no
    /// cap unless count/until were recorded.
    private func nextOccurrence(record: [String: Any], now: Date) -> Double? {
        guard let startMs = (record["scheduledAt"] as? NSNumber)?.doubleValue, startMs > 0 else {
            return nil
        }
        let nowMs = now.timeIntervalSince1970 * 1000
        if startMs > nowMs { return startMs }
        let mode = record["repeatMode"] as? String
        if mode == "none" { return nil }
        if mode == "daily" || mode == "weekly" {
            let stepDays = mode == "daily" ? 1 : 7
            let start = Date(timeIntervalSince1970: startMs / 1000)
            let calendar = Calendar.current
            func occurrence(_ index: Int) -> Date? {
                calendar.date(byAdding: .day, value: index * stepDays, to: start)
            }
            var index = max(1, Int(now.timeIntervalSince(start) / Double(stepDays * 86_400)))
            while let candidate = occurrence(index), candidate <= now { index += 1 }
            while index > 1, let previous = occurrence(index - 1), previous > now { index -= 1 }
            guard let candidate = occurrence(index), candidate > now else { return nil }
            return candidate.timeIntervalSince1970 * 1000
        }
        let repeatMinutes = (record["repeatIntervalMinutes"] as? NSNumber)?.doubleValue ?? 0
        guard repeatMinutes > 0 else { return nil }
        // Same interval repeatPlan armed (60s floor included).
        let intervalMs = max(60, repeatMinutes * 60) * 1000
        let index = Int((nowMs - startMs) / intervalMs) + 1
        if let count = (record["repeatScheduledCount"] as? NSNumber)?.intValue,
           count > 0, index > count - 1 {
            return nil
        }
        let candidateMs = startMs + Double(index) * intervalMs
        if let untilMs = (record["repeatUntil"] as? NSNumber)?.doubleValue,
           candidateMs > untilMs + 1000 {
            return nil
        }
        return candidateMs > nowMs ? candidateMs : nil
    }

    // MARK: - Stored records

    private func platformIds(_ record: [String: Any]) -> [UUID] {
        var raw = record["platformIds"] as? [String] ?? []
        if raw.isEmpty, let single = record["platformId"] as? String, !single.isEmpty {
            raw = [single]
        }
        return raw.compactMap { UUID(uuidString: $0) }
    }

    private func notificationIds(_ record: [String: Any], fallbackId: String?) -> [String] {
        // Records armed by current code store their exact identifiers
        // (fresh token per arming); those are authoritative.
        if let ids = record["notificationIds"] as? [String] { return ids }
        guard let fallbackId else { return [] }
        // Legacy records stored no identifiers: their pending requests
        // used the alarm id itself, then id#1, id#2, … for a series.
        // Reconstruct that scheme so cancel/list/stop still reach every
        // occurrence; removing an identifier that was never armed is a
        // no-op.
        var ids = [fallbackId]
        let mode = record["repeatMode"] as? String
        let repeatMinutes = (record["repeatIntervalMinutes"] as? NSNumber)?.doubleValue ?? 0
        if mode == "series" || (mode == nil && repeatMinutes > 0) {
            let count = (record["repeatScheduledCount"] as? NSNumber)?.intValue
                ?? seriesOccurrenceCap
            let suffixes = min(max(count, 1), 64)
            if suffixes > 1 {
                ids += (1..<suffixes).map { "\(fallbackId)#\($0)" }
            }
        }
        return ids
    }

    private func cancelPrevious(
        _ previous: [String: Any]?, id: String,
        keepingPlatform: Set<UUID>, keepingNotifications: Set<String>
    ) {
        guard let previous else { return }
        cancelPlatform(
            previous, fallbackNotificationId: id,
            keepingPlatform: keepingPlatform,
            keepingNotifications: keepingNotifications)
    }

    private func cancelPlatform(
        _ record: [String: Any], fallbackNotificationId: String?,
        keepingPlatform: Set<UUID>, keepingNotifications: Set<String>
    ) {
        if #available(iOS 26.0, *) {
            #if canImport(AlarmKit)
            for uuid in platformIds(record) where !keepingPlatform.contains(uuid) {
                try? AlarmManager.shared.cancel(id: uuid)
            }
            #endif
        }
        // Stored identifiers when present; the reconstructed legacy
        // scheme (id, id#1, …) for records that stored none.
        let known = notificationIds(record, fallbackId: fallbackNotificationId)
        let pending = known.filter { !keepingNotifications.contains($0) }
        if !pending.isEmpty {
            UNUserNotificationCenter.current()
                .removePendingNotificationRequests(withIdentifiers: pending)
        }
    }

    private func loadRecords() -> [String: [String: Any]] {
        UserDefaults.standard.dictionary(forKey: defaultsKey) as? [String: [String: Any]] ?? [:]
    }

    private func records() -> [String: [String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        return loadRecords()
    }

    private func put(_ record: [String: Any], id: String) {
        lock.lock()
        defer { lock.unlock() }
        var all = loadRecords()
        all[id] = record
        UserDefaults.standard.set(all, forKey: defaultsKey)
    }

    private func removeRecord(id: String) {
        lock.lock()
        defer { lock.unlock() }
        var all = loadRecords()
        all.removeValue(forKey: id)
        UserDefaults.standard.set(all, forKey: defaultsKey)
    }
}

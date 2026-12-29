import AppKit
import SwiftUI

struct Agent: Decodable, Identifiable {
    let id: String
    let name: String
    let busy: Bool
}

struct Client: Decodable {
    let name: String
    let busy: Bool
    let last: Double?
}

struct Instance: Decodable, Identifiable {
    let id, name, kind, status: String
    let open, enabled, busy: Bool
    let threads: [Agent]
    let clients: [Client]
    let pids: [pid_t]
}

struct Update: Decodable {
    var instances: [Instance]?
    var activate: pid_t?
    var error: String?
}

func send(_ op: String, _ id: String? = nil, thread: String? = nil) {
    var command = ["op": op]
    command["id"] = id
    command["thread"] = thread
    guard var data = try? JSONEncoder().encode(command) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

final class Model: ObservableObject {
    @Published var instances: [Instance] = []
    @Published var active: String?
    @Published var error: String?
}

struct Sidebar: View {
    @ObservedObject var model: Model

    var body: some View {
        VStack(spacing: 0) {
            Button {
                send("create", model.active)
            } label: {
                Label("Новый инстанс", systemImage: "plus")
                    .frame(maxWidth: .infinity)
            }
            .disabled(model.active == nil)
            .padding(10)
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(model.instances) { item in
                        VStack(alignment: .leading, spacing: 5) {
                            Button {
                                send("open", item.id)
                            } label: {
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(item.busy ? Color.green : item.open ? Color.accentColor : Color.secondary.opacity(0.35))
                                        .frame(width: 8, height: 8)
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(item.name).fontWeight(.semibold).lineLimit(1)
                                        Text((item.kind == "agent" ? "Агент" : "Личный") + " · " + item.status)
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer(minLength: 0)
                                    Image(systemName: item.open ? "bubble.left" : "play")
                                        .foregroundStyle(.secondary)
                                }
                                .padding(8)
                                .background(item.id == model.active ? Color.accentColor.opacity(0.12) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .help(item.open ? "Вернуться к чату" : "Запустить инстанс")
                            ForEach(item.threads) { agent in
                                Button {
                                    send("thread", item.id, thread: agent.id)
                                } label: {
                                    HStack {
                                        Text(agent.name).lineLimit(1)
                                        Spacer()
                                        if agent.busy { Text("Работает").foregroundStyle(.green) }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .padding(.leading, 24)
                                .padding(.trailing, 8)
                                .padding(.vertical, 2)
                            }
                            ForEach(item.clients.indices, id: \.self) { index in
                                let client = item.clients[index]
                                HStack {
                                    Text("MCP · " + client.name).lineLimit(1)
                                    Spacer(minLength: 0)
                                    if client.busy {
                                        Text("Работает").foregroundStyle(.green)
                                    } else if let time = client.last {
                                        Text(Date(timeIntervalSince1970: time / 1000), style: .time)
                                    }
                                }
                                .font(.caption).foregroundStyle(.secondary)
                                .padding(.leading, 24).padding(.trailing, 8)
                            }
                            if item.open && item.enabled {
                                Button("Забрать управление") { send("take", item.id) }
                                    .controlSize(.small).padding(.leading, 24).padding(.top, 3)
                            }
                        }
                    }
                }
                .padding(8)
            }
            if let error = model.error {
                Divider()
                Text(error).font(.caption).foregroundStyle(.orange).padding(10)
            }
        }
        .frame(minWidth: 225, minHeight: 180)
    }
}

final class Panel: NSObject, NSWindowDelegate {
    let model = Model()
    let smoke = CommandLine.arguments.contains("--smoke")
    let window = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 252, height: 420),
                         styleMask: [.titled, .closable, .resizable, .nonactivatingPanel, .utilityWindow],
                         backing: .buffered, defer: false)
    var ready = false

    func start() {
        window.title = "Agent Browser"
        window.level = .floating
        window.hidesOnDeactivate = false
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.contentView = NSHostingView(rootView: Sidebar(model: model))
        window.contentMinSize = NSSize(width: 225, height: 180)
        window.setContentSize(NSSize(width: 252, height: 420))
        if let frame = NSScreen.main?.visibleFrame {
            window.setFrameTopLeftPoint(NSPoint(x: frame.minX + 10, y: frame.maxY - 92))
        }
        window.delegate = self
        if !smoke {
            NSWorkspace.shared.notificationCenter.addObserver(
                self, selector: #selector(syncVisibility),
                name: NSWorkspace.didActivateApplicationNotification, object: nil)
        }
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                guard let update = try? JSONDecoder().decode(Update.self, from: Data(line.utf8)) else { continue }
                DispatchQueue.main.async { self.apply(update) }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    @objc func syncVisibility() {
        guard !smoke, let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return }
        if let instance = model.instances.first(where: { $0.pids.contains(pid) }) {
            model.active = instance.id
            if !window.isVisible { window.orderFrontRegardless() }
        } else if pid != ProcessInfo.processInfo.processIdentifier {
            model.active = nil
            window.orderOut(nil)
        }
    }

    func apply(_ update: Update) {
        if let items = update.instances { model.instances = items }
        model.error = update.error
        if !smoke, let pid = update.activate, model.instances.contains(where: { $0.pids.contains(pid) }) {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        }
        syncVisibility()
        if !ready && update.instances != nil {
            ready = true
            window.contentView?.layoutSubtreeIfNeeded()
            send("ready")
        }
    }

    func windowWillClose(_ notification: Notification) {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let panel = Panel()
panel.start()
app.run()

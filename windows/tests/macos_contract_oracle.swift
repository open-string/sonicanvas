// Compiled together with the current Mac Model/Engine sources, without copying
// their implementation. This is the reference process for cross-platform tests.
import Foundation

@main
struct ContractOracle {
    static func main() throws {
        let engine = try RoutingEngine()
        while let line = readLine() {
            do {
                guard let request = JSONValue.parse(line) else { throw ModelError("invalid JSON") }
                let spec = request["spec"] ?? .object([:])
                let result: JSONValue
                switch request["op"]?.stringValue {
                case "node": result = try createNode(spec).json
                case "edge": result = try createEdge(from: spec["from"], to: spec["to"], muted: spec["muted"], midi: spec["midi"]?.boolValue).json
                case "ports":
                    let node = try Node.decode(from: spec)
                    result = ["in": .int(Int64(inPortCount(node))), "out": .int(Int64(outPortCount(node))),
                              "midiIn": .int(Int64(midiInCount(node))), "midiOut": .int(Int64(midiOutCount(node)))]
                case "profile.add": result = try engine.addProfile(spec).json
                case "profile.import": result = try engine.importProfile(spec).json
                case "snapshot": result = engine.snapshot()
                default: throw ModelError("unknown contract operation")
                }
                print(JSONValue.object(["ok": true, "data": result]).encoded())
            } catch {
                print(JSONValue.object(["ok": false, "error": .string("\(error)")]).encoded())
            }
        }
    }
}
